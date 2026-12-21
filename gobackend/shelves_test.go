package main

import (
	"bytes"
	"context"
	dbsql "database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

// ── Helpers ─────────────────────────────────────────────────────────────

// callShelfHandler invokes a shelf/list handler directly (with a mocked
// authenticated user) so GORM callbacks used to inject faults run in the
// test goroutine, deterministically — no real race timing needed.
func callShelfHandler(t *testing.T, handler http.HandlerFunc, method, path string, body interface{}, pathID string) (int, []byte) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode request body: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	req = req.WithContext(context.WithValue(req.Context(), userContextKey, AuthUser{UserID: 1, Name: "Tester"}))
	if pathID != "" {
		req.SetPathValue("id", pathID)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec.Code, rec.Body.Bytes()
}

func decodeShelfBody(t *testing.T, data []byte, v interface{}) {
	t.Helper()
	if err := json.Unmarshal(data, v); err != nil {
		t.Fatalf("decode response %q: %v", data, err)
	}
}

func makeShelfListFixture(t *testing.T, db *gorm.DB, prefix string) List {
	t.Helper()
	l := List{Name: uniqueShelfTestName(prefix)}
	if err := db.Create(&l).Error; err != nil {
		t.Fatalf("create list fixture: %v", err)
	}
	return l
}

func makeShelfFixture(t *testing.T, db *gorm.DB, prefix string, listID uint, position int) Shelf {
	t.Helper()
	s := Shelf{Name: uniqueShelfTestName(prefix), ListID: listID, Position: position}
	if err := db.Create(&s).Error; err != nil {
		t.Fatalf("create shelf fixture: %v", err)
	}
	return s
}

func makeItemOnShelfFixture(t *testing.T, db *gorm.DB, prefix string, shelfID uint, count int) Item {
	t.Helper()
	it := Item{Name: uniqueShelfTestName(prefix)}
	if err := db.Create(&it).Error; err != nil {
		t.Fatalf("create item fixture: %v", err)
	}
	if err := db.Create(&ItemShelf{ItemID: it.ID, ShelfID: shelfID, Count: count}).Error; err != nil {
		t.Fatalf("create item_shelf fixture: %v", err)
	}
	return it
}

// openShelvesAuxDB opens a second connection pool to the same SQLite file so
// a callback running inside a transaction can still commit a concurrent write
// (the handler pool has MaxOpenConns(1); using it from inside the tx would
// deadlock).
func openShelvesAuxDB(t *testing.T) *gorm.DB {
	t.Helper()
	path := os.Getenv("DB_PATH")
	if path == "" {
		path = testDBPath
	}
	dsn := path + "?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)"
	aux, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open auxiliary db: %v", err)
	}
	sqlDB, err := aux.DB()
	if err != nil {
		t.Fatalf("get auxiliary sql.DB: %v", err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { sqlDB.Close() })
	return aux
}

func captureAppLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	l := GetLogger()
	var buf bytes.Buffer
	l.mu.Lock()
	old := l.stdLogger
	l.stdLogger = log.New(&buf, "", 0)
	l.mu.Unlock()
	t.Cleanup(func() {
		l.mu.Lock()
		l.stdLogger = old
		l.mu.Unlock()
	})
	return &buf
}

// ── F5/D2: shelf create/rename ShelfAudit is atomic ─────────────────────

// A failed ShelfAudit insert must roll back the create — the old code
// committed the shelf first and only logged the audit failure.
func TestCreateShelfAuditFailureRollsBackCreate(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "AtomicCreateList")
	name := uniqueShelfTestName("AtomicCreateShelf")

	cb := db.Callback().Create().Before("gorm:create")
	if err := cb.Register("test:fail_shelf_audit_create", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*ShelfAudit); ok {
			tx.AddError(errors.New("injected ShelfAudit insert failure"))
		}
	}); err != nil {
		t.Fatalf("register create callback: %v", err)
	}
	defer cb.Remove("test:fail_shelf_audit_create")

	status, body := callShelfHandler(t, handleCreateShelf(db), "POST", "/api/shelves",
		map[string]interface{}{"name": name, "listId": list.ID}, "")
	if status != http.StatusInternalServerError {
		t.Fatalf("expected 500 when ShelfAudit insert fails, got %d: %s", status, body)
	}

	var shelfCount int64
	if err := db.Model(&Shelf{}).Where("name = ?", name).Count(&shelfCount).Error; err != nil {
		t.Fatal(err)
	}
	if shelfCount != 0 {
		t.Fatalf("shelf %q was committed despite audit failure (count=%d)", name, shelfCount)
	}
	var auditCount int64
	if err := db.Model(&ShelfAudit{}).Where("name = ?", name).Count(&auditCount).Error; err != nil {
		t.Fatal(err)
	}
	if auditCount != 0 {
		t.Fatalf("expected no ShelfAudit row, got %d", auditCount)
	}
}

// A failed ShelfAudit insert must roll back the rename (name stays old,
// status 500) instead of committing the rename and swallowing the error.
func TestRenameShelfAuditFailureRollsBackRename(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "AtomicRenameList")
	shelf := makeShelfFixture(t, db, "AtomicRenameShelf", list.ID, 1)
	newName := uniqueShelfTestName("AtomicRenamed")

	cb := db.Callback().Create().Before("gorm:create")
	if err := cb.Register("test:fail_shelf_audit_rename", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*ShelfAudit); ok {
			tx.AddError(errors.New("injected ShelfAudit insert failure"))
		}
	}); err != nil {
		t.Fatalf("register create callback: %v", err)
	}
	defer cb.Remove("test:fail_shelf_audit_rename")

	status, body := callShelfHandler(t, handleUpdateShelf(db), "PATCH",
		fmt.Sprintf("/api/shelf/%d", shelf.ID), map[string]interface{}{"name": newName}, fmt.Sprint(shelf.ID))
	if status != http.StatusInternalServerError {
		t.Fatalf("expected 500 when ShelfAudit insert fails, got %d: %s", status, body)
	}

	var got Shelf
	if err := db.First(&got, shelf.ID).Error; err != nil {
		t.Fatalf("reload shelf: %v", err)
	}
	if got.Name != shelf.Name {
		t.Fatalf("rename committed despite audit failure: name=%q, want %q", got.Name, shelf.Name)
	}
	var auditCount int64
	if err := db.Model(&ShelfAudit{}).Where("shelf_id = ? AND action = ?", shelf.ID, "renamed").Count(&auditCount).Error; err != nil {
		t.Fatal(err)
	}
	if auditCount != 0 {
		t.Fatalf("expected no renamed ShelfAudit row, got %d", auditCount)
	}
}

// ── F13: shelf update/delete RowsAffected → 404 ─────────────────────────

// Rename racing a delete: the lookup sees the shelf, the UPDATE affects 0
// rows. Old code returned 200 + a ShelfAudit row for a vanished shelf.
func TestUpdateShelfRowsAffectedZeroReturns404(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "UpdateShelf404List")
	shelf := makeShelfFixture(t, db, "UpdateShelf404", list.ID, 1)
	aux := openShelvesAuxDB(t)

	var fired bool
	cb := db.Callback().Query().After("gorm:query")
	if err := cb.Register("test:delete_shelf_after_update_lookup", func(q *gorm.DB) {
		sql := q.Statement.SQL.String()
		if fired || !strings.Contains(sql, "FROM `shelves`") {
			return
		}
		fired = true
		if err := aux.Exec("DELETE FROM shelves WHERE id = ?", shelf.ID).Error; err != nil {
			q.AddError(err)
		}
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}
	defer cb.Remove("test:delete_shelf_after_update_lookup")

	status, body := callShelfHandler(t, handleUpdateShelf(db), "PATCH",
		fmt.Sprintf("/api/shelf/%d", shelf.ID), map[string]interface{}{"name": "Should Not Land"}, fmt.Sprint(shelf.ID))
	if status != http.StatusNotFound {
		t.Fatalf("expected 404 when shelf vanished before UPDATE, got %d: %s", status, body)
	}

	var auditCount int64
	if err := db.Model(&ShelfAudit{}).Where("shelf_id = ? AND action = ?", shelf.ID, "renamed").Count(&auditCount).Error; err != nil {
		t.Fatal(err)
	}
	if auditCount != 0 {
		t.Fatalf("expected no renamed ShelfAudit row for vanished shelf, got %d", auditCount)
	}
}

// Delete racing a delete: the DELETE affects 0 rows; old code returned 200
// and appended a second ShelfAudit "deleted" row.
func TestDeleteShelfRowsAffectedZeroReturns404(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "DeleteShelf404List")
	makeShelfFixture(t, db, "DeleteShelf404Default", list.ID, 1)
	shelf := makeShelfFixture(t, db, "DeleteShelf404Target", list.ID, 2)
	aux := openShelvesAuxDB(t)

	var fired bool
	cb := db.Callback().Query().After("gorm:query")
	if err := cb.Register("test:delete_shelf_after_delete_lookup", func(q *gorm.DB) {
		sql := q.Statement.SQL.String()
		if fired || !strings.Contains(sql, "FROM `shelves`") {
			return
		}
		fired = true
		if err := aux.Exec("DELETE FROM shelves WHERE id = ?", shelf.ID).Error; err != nil {
			q.AddError(err)
		}
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}
	defer cb.Remove("test:delete_shelf_after_delete_lookup")

	status, body := callShelfHandler(t, handleDeleteShelf(db), "DELETE",
		fmt.Sprintf("/api/shelf/%d", shelf.ID), nil, fmt.Sprint(shelf.ID))
	if status != http.StatusNotFound {
		t.Fatalf("expected 404 when shelf vanished before DELETE, got %d: %s", status, body)
	}

	var auditCount int64
	if err := db.Model(&ShelfAudit{}).Where("shelf_id = ? AND action = ?", shelf.ID, "deleted").Count(&auditCount).Error; err != nil {
		t.Fatal(err)
	}
	if auditCount != 0 {
		t.Fatalf("expected no deleted ShelfAudit row for already-deleted shelf, got %d", auditCount)
	}
}

// ── F6: list delete writes per-shelf ShelfAudit rows ────────────────────

func TestDeleteListWritesShelfAuditRows(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "AuditDeleteList")
	s1 := makeShelfFixture(t, db, "AuditDeleteShelf1", list.ID, 1)
	s2 := makeShelfFixture(t, db, "AuditDeleteShelf2", list.ID, 2)

	status, body := callShelfHandler(t, handleDeleteList(db), "DELETE",
		fmt.Sprintf("/api/lists/%d", list.ID), nil, fmt.Sprint(list.ID))
	if status != http.StatusOK {
		t.Fatalf("expected 200 deleting list, got %d: %s", status, body)
	}

	var audits []ShelfAudit
	if err := db.Where("shelf_id IN ? AND action = ?", []uint{s1.ID, s2.ID}, "deleted").Find(&audits).Error; err != nil {
		t.Fatal(err)
	}
	if len(audits) != 2 {
		t.Fatalf("expected 2 deleted ShelfAudit rows, got %d: %+v", len(audits), audits)
	}
	byShelf := make(map[uint]ShelfAudit, len(audits))
	for _, a := range audits {
		byShelf[a.ShelfID] = a
	}
	for _, want := range []Shelf{s1, s2} {
		got, ok := byShelf[want.ID]
		if !ok {
			t.Fatalf("missing deleted ShelfAudit row for shelf %d (%s)", want.ID, want.Name)
		}
		if got.Name != want.Name {
			t.Fatalf("shelf %d audit name = %q, want %q", want.ID, got.Name, want.Name)
		}
		if got.ListID == nil || *got.ListID != list.ID {
			t.Fatalf("shelf %d audit listId = %v, want %d", want.ID, got.ListID, list.ID)
		}
	}
}

// The per-shelf audit rows must be part of the list-delete transaction: a
// failed ShelfAudit insert has to roll the whole delete back.
func TestDeleteListShelfAuditFailureRollsBack(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "RollbackDeleteList")
	shelf := makeShelfFixture(t, db, "RollbackDeleteShelf", list.ID, 1)

	cb := db.Callback().Create().Before("gorm:create")
	if err := cb.Register("test:fail_list_delete_shelf_audit", func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*ShelfAudit); ok {
			tx.AddError(errors.New("injected ShelfAudit insert failure"))
		}
	}); err != nil {
		t.Fatalf("register create callback: %v", err)
	}
	defer cb.Remove("test:fail_list_delete_shelf_audit")

	status, body := callShelfHandler(t, handleDeleteList(db), "DELETE",
		fmt.Sprintf("/api/lists/%d", list.ID), nil, fmt.Sprint(list.ID))
	if status != http.StatusInternalServerError {
		t.Fatalf("expected 500 when ShelfAudit insert fails, got %d: %s", status, body)
	}

	var gotList List
	if err := db.First(&gotList, list.ID).Error; err != nil {
		t.Fatalf("list delete must roll back when ShelfAudit fails: %v", err)
	}
	var gotShelf Shelf
	if err := db.First(&gotShelf, shelf.ID).Error; err != nil {
		t.Fatalf("shelf delete must roll back when ShelfAudit fails: %v", err)
	}
	var auditCount int64
	if err := db.Model(&ShelfAudit{}).Where("shelf_id = ? AND action = ?", shelf.ID, "deleted").Count(&auditCount).Error; err != nil {
		t.Fatal(err)
	}
	if auditCount != 0 {
		t.Fatalf("expected no deleted ShelfAudit row after rollback, got %d", auditCount)
	}
}

// ── F8/F9/D1: deleteShelf merge target + error classification ───────────

// A reorder that commits after the pre-check but before the delete
// transaction changes which shelf is the list's default. The transaction
// must re-resolve it and merge onto the NEW default (C), not the stale one
// (A). Old code used the out-of-tx defaultShelf and moved rows to A.
func TestDeleteShelfResolvesMergeTargetInsideTx(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "InTxMergeList")
	a := makeShelfFixture(t, db, "InTxMergeA", list.ID, 1)
	b := makeShelfFixture(t, db, "InTxMergeB", list.ID, 2)
	c := makeShelfFixture(t, db, "InTxMergeC", list.ID, 3)
	item := makeItemOnShelfFixture(t, db, "InTxMergeItem", b.ID, 2)
	aux := openShelvesAuxDB(t)

	var fired bool
	cb := db.Callback().Query().After("gorm:query")
	if err := cb.Register("test:reorder_after_default_precheck", func(q *gorm.DB) {
		sql := q.Statement.SQL.String()
		if fired || !strings.Contains(sql, "FROM `shelves`") || !strings.Contains(sql, "list_id = ?") {
			return
		}
		fired = true
		// Simulate a concurrent reorder moving C to position 1.
		if err := aux.Exec(
			"UPDATE shelves SET position = CASE id WHEN ? THEN 1 WHEN ? THEN 2 ELSE 3 END WHERE list_id = ?",
			c.ID, a.ID, list.ID).Error; err != nil {
			q.AddError(err)
		}
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}
	defer cb.Remove("test:reorder_after_default_precheck")

	status, body := callShelfHandler(t, handleDeleteShelf(db), "DELETE",
		fmt.Sprintf("/api/shelf/%d", b.ID), nil, fmt.Sprint(b.ID))
	if status != http.StatusOK {
		t.Fatalf("expected 200 deleting shelf B, got %d: %s", status, body)
	}
	if !fired {
		t.Fatal("reorder callback did not fire on the default-shelf pre-check")
	}

	var rows []ItemShelf
	if err := db.Where("item_id = ?", item.ID).Find(&rows).Error; err != nil {
		t.Fatal(err)
	}
	if len(rows) != 1 {
		t.Fatalf("expected 1 item_shelf row after delete, got %d: %+v", len(rows), rows)
	}
	if rows[0].ShelfID != c.ID {
		t.Fatalf("item merged onto shelf %d, want new in-tx default %d (stale pre-check target was %d)",
			rows[0].ShelfID, c.ID, a.ID)
	}
	if rows[0].Count != 2 {
		t.Fatalf("merged count = %d, want 2", rows[0].Count)
	}
}

// A concurrent reorder can also promote the shelf being deleted to default
// between the pre-check and the transaction. Merging it into itself would
// double its counts, so the transaction must reject with the same 400.
func TestDeleteShelfRejectsConcurrentlyPromotedDefault(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "PromoteDefaultList")
	a := makeShelfFixture(t, db, "PromoteDefaultA", list.ID, 1)
	b := makeShelfFixture(t, db, "PromoteDefaultB", list.ID, 2)
	c := makeShelfFixture(t, db, "PromoteDefaultC", list.ID, 3)
	item := makeItemOnShelfFixture(t, db, "PromoteDefaultItem", b.ID, 2)
	aux := openShelvesAuxDB(t)

	var fired bool
	cb := db.Callback().Query().After("gorm:query")
	if err := cb.Register("test:promote_default_after_precheck", func(q *gorm.DB) {
		sql := q.Statement.SQL.String()
		if fired || !strings.Contains(sql, "FROM `shelves`") || !strings.Contains(sql, "list_id = ?") {
			return
		}
		fired = true
		// Simulate a concurrent reorder making B (the shelf being deleted) first.
		if err := aux.Exec(
			"UPDATE shelves SET position = CASE id WHEN ? THEN 1 WHEN ? THEN 2 ELSE 3 END WHERE list_id = ?",
			b.ID, a.ID, list.ID).Error; err != nil {
			q.AddError(err)
		}
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}
	defer cb.Remove("test:promote_default_after_precheck")

	status, body := callShelfHandler(t, handleDeleteShelf(db), "DELETE",
		fmt.Sprintf("/api/shelf/%d", b.ID), nil, fmt.Sprint(b.ID))
	if status != http.StatusBadRequest {
		t.Fatalf("expected 400 when shelf became default mid-flight, got %d: %s", status, body)
	}
	var errBody map[string]string
	decodeShelfBody(t, body, &errBody)
	if errBody["error"] != "cannot delete the default shelf" {
		t.Fatalf("error = %q, want 'cannot delete the default shelf'", errBody["error"])
	}

	var still Shelf
	if err := db.First(&still, b.ID).Error; err != nil {
		t.Fatalf("shelf B must not be deleted: %v", err)
	}
	var rows int64
	if err := db.Model(&ItemShelf{}).Where("item_id = ? AND shelf_id = ?", item.ID, b.ID).Count(&rows).Error; err != nil {
		t.Fatal(err)
	}
	if rows != 1 {
		t.Fatalf("expected item to remain on shelf B, rows=%d", rows)
	}
	_ = c
}

// A non-ErrRecordNotFound error on the merge-target lookup must abort the
// transaction, not be treated as "row absent" and moved.
func TestDeleteShelfMergeLookupErrorAborts(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "MergeErrList")
	makeShelfFixture(t, db, "MergeErrDefault", list.ID, 1)
	b := makeShelfFixture(t, db, "MergeErrTarget", list.ID, 2)
	item := makeItemOnShelfFixture(t, db, "MergeErrItem", b.ID, 2)

	var fired bool
	cb := db.Callback().Query().Before("gorm:query")
	if err := cb.Register("test:fail_merge_lookup", func(q *gorm.DB) {
		if fired || q.Statement.Table != "item_shelves" {
			return
		}
		// Only First(&existing) (Dest *ItemShelf), not the Find(&itemShelves)
		// list query whose Dest is *[]ItemShelf. Adding the error BEFORE the
		// query keeps it a pure non-ErrRecordNotFound lookup failure.
		if _, ok := q.Statement.Dest.(*ItemShelf); !ok {
			return
		}
		fired = true
		q.AddError(errors.New("injected item_shelf lookup failure"))
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}
	defer cb.Remove("test:fail_merge_lookup")

	status, body := callShelfHandler(t, handleDeleteShelf(db), "DELETE",
		fmt.Sprintf("/api/shelf/%d", b.ID), nil, fmt.Sprint(b.ID))
	if status != http.StatusInternalServerError {
		t.Fatalf("expected 500 when merge-target lookup fails, got %d: %s", status, body)
	}

	var stillShelf Shelf
	if err := db.First(&stillShelf, b.ID).Error; err != nil {
		t.Fatalf("shelf must survive a failed merge lookup: %v", err)
	}
	var row ItemShelf
	if err := db.Where("item_id = ? AND shelf_id = ?", item.ID, b.ID).First(&row).Error; err != nil {
		t.Fatalf("item_shelf row must stay on shelf B: %v", err)
	}
	if row.Count != 2 {
		t.Fatalf("item_shelf count = %d, want 2", row.Count)
	}
	var auditCount int64
	if err := db.Model(&ShelfAudit{}).Where("shelf_id = ? AND action = ?", b.ID, "deleted").Count(&auditCount).Error; err != nil {
		t.Fatal(err)
	}
	if auditCount != 0 {
		t.Fatalf("expected no deleted ShelfAudit row after aborted delete, got %d", auditCount)
	}
}

// A non-ErrRecordNotFound error on the default-shelf pre-check must be
// reported as an internal error, not mislabeled "no default shelf found".
func TestDeleteShelfDefaultLookupErrorNotMisreported(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "DefaultErrList")
	makeShelfFixture(t, db, "DefaultErrA", list.ID, 1)
	b := makeShelfFixture(t, db, "DefaultErrB", list.ID, 2)

	var fired bool
	cb := db.Callback().Query().After("gorm:query")
	if err := cb.Register("test:fail_default_lookup", func(q *gorm.DB) {
		sql := q.Statement.SQL.String()
		if fired || !strings.Contains(sql, "FROM `shelves`") || !strings.Contains(sql, "list_id = ?") {
			return
		}
		fired = true
		q.AddError(errors.New("injected default shelf lookup failure"))
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}
	defer cb.Remove("test:fail_default_lookup")

	status, body := callShelfHandler(t, handleDeleteShelf(db), "DELETE",
		fmt.Sprintf("/api/shelf/%d", b.ID), nil, fmt.Sprint(b.ID))
	if status != http.StatusInternalServerError {
		t.Fatalf("expected 500 when default-shelf lookup fails, got %d: %s", status, body)
	}
	var errBody map[string]string
	decodeShelfBody(t, body, &errBody)
	if errBody["error"] != "internal server error" {
		t.Fatalf("error = %q, want 'internal server error' (not the no-default-shelf message)", errBody["error"])
	}
	var still Shelf
	if err := db.First(&still, b.ID).Error; err != nil {
		t.Fatalf("shelf must survive failed lookup: %v", err)
	}
}

// The "no default shelf found" 500 branch must log with shelf and list ids
// (it was the one failure branch in shelves.go with no log call).
func TestDeleteShelfMissingDefaultLogsFailure(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "NoDefaultLogList")
	shelf := makeShelfFixture(t, db, "NoDefaultLogShelf", list.ID, 1)
	aux := openShelvesAuxDB(t)

	var fired bool
	cb := db.Callback().Query().After("gorm:query")
	if err := cb.Register("test:delete_last_shelf_after_lookup", func(q *gorm.DB) {
		sql := q.Statement.SQL.String()
		if fired || !strings.Contains(sql, "FROM `shelves`") {
			return
		}
		fired = true
		// Simulate the shelf being deleted right after the handler loaded it:
		// the list then has no default shelf at all.
		if err := aux.Exec("DELETE FROM shelves WHERE id = ?", shelf.ID).Error; err != nil {
			q.AddError(err)
		}
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}
	defer cb.Remove("test:delete_last_shelf_after_lookup")

	logBuf := captureAppLog(t)
	status, body := callShelfHandler(t, handleDeleteShelf(db), "DELETE",
		fmt.Sprintf("/api/shelf/%d", shelf.ID), nil, fmt.Sprint(shelf.ID))
	if status != http.StatusInternalServerError {
		t.Fatalf("expected 500 when no default shelf exists, got %d: %s", status, body)
	}
	var errBody map[string]string
	decodeShelfBody(t, body, &errBody)
	if errBody["error"] != "no default shelf found for this list" {
		t.Fatalf("error = %q, want 'no default shelf found for this list'", errBody["error"])
	}
	logged := logBuf.String()
	if !strings.Contains(logged, "no default shelf found for shelf") {
		t.Fatalf("expected error log for missing default shelf, got %q", logged)
	}
	if !strings.Contains(logged, fmt.Sprintf("shelf %d", shelf.ID)) || !strings.Contains(logged, fmt.Sprintf("list %d", list.ID)) {
		t.Fatalf("expected log to include shelf %d and list %d, got %q", shelf.ID, list.ID, logged)
	}
}

// F9's second site: moveItem's target lookup must not treat a DB error as
// "row absent" and proceed to INSERT. Old code created the target and
// returned 200; new code aborts (500) and the tx rolls back.
func TestMoveItemTargetLookupErrorAborts(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "MoveErrList")
	s1 := makeShelfFixture(t, db, "MoveErrSource", list.ID, 1)
	s2 := makeShelfFixture(t, db, "MoveErrTarget", list.ID, 2)
	item := makeItemOnShelfFixture(t, db, "MoveErrItem", s1.ID, 2)

	var lookups int
	cb := db.Callback().Query().Before("gorm:query")
	if err := cb.Register("test:fail_move_target_lookup", func(q *gorm.DB) {
		if q.Statement.Table != "item_shelves" {
			return
		}
		if _, ok := q.Statement.Dest.(*ItemShelf); !ok {
			return
		}
		lookups++
		if lookups == 2 { // 1 = source row, 2 = target row
			q.AddError(errors.New("injected target lookup failure"))
		}
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}
	defer cb.Remove("test:fail_move_target_lookup")

	status, body := callShelfHandler(t, handleMoveItem(db), "POST", "/api/item-shelf/move",
		map[string]interface{}{
			"itemId": item.ID, "sourceShelfId": s1.ID, "targetShelfId": s2.ID, "quantity": 1,
		}, "")
	if status != http.StatusInternalServerError {
		t.Fatalf("expected 500 when target lookup fails, got %d: %s", status, body)
	}

	var src ItemShelf
	if err := db.Where("item_id = ? AND shelf_id = ?", item.ID, s1.ID).First(&src).Error; err != nil {
		t.Fatalf("source row must remain after rollback: %v", err)
	}
	if src.Count != 2 {
		t.Fatalf("source count = %d, want 2 after rollback", src.Count)
	}
	var targetRows int64
	if err := db.Model(&ItemShelf{}).Where("item_id = ? AND shelf_id = ?", item.ID, s2.ID).Count(&targetRows).Error; err != nil {
		t.Fatal(err)
	}
	if targetRows != 0 {
		t.Fatalf("expected no target row after rollback, got %d", targetRows)
	}
}

// ── F10: reorder validation inside the transaction ──────────────────────

// A stale payload (client captured [A,B] before a third shelf C was created)
// must be rejected with 400 and leave the order untouched.
func TestReorderRejectsStalePermutationAfterConcurrentCreate(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "StaleReorderList")
	a := makeShelfFixture(t, db, "StaleReorderA", list.ID, 1)
	b := makeShelfFixture(t, db, "StaleReorderB", list.ID, 2)
	stale := []uint{b.ID, a.ID}
	// "Concurrent" create committed after the client built its payload.
	c := makeShelfFixture(t, db, "StaleReorderC", list.ID, 3)

	status, body := callShelfHandler(t, handleReorderShelves(db), "POST", "/api/shelves/reorder",
		map[string]interface{}{"listId": list.ID, "shelfIds": stale}, "")
	if status != http.StatusBadRequest {
		t.Fatalf("expected 400 for stale permutation, got %d: %s", status, body)
	}
	var errBody map[string]string
	decodeShelfBody(t, body, &errBody)
	if errBody["error"] != "invalid shelf order" {
		t.Fatalf("error = %q, want 'invalid shelf order'", errBody["error"])
	}

	var shelves []Shelf
	if err := db.Where("list_id = ?", list.ID).Order("position ASC, id ASC").Find(&shelves).Error; err != nil {
		t.Fatal(err)
	}
	if len(shelves) != 3 || shelves[0].ID != a.ID || shelves[1].ID != b.ID || shelves[2].ID != c.ID {
		t.Fatalf("order changed by rejected reorder: %+v", shelves)
	}
}

// Pins the core F10 change: the membership pluck must run on the transaction
// session (ConnPool is *sql.Tx), not on db before BEGIN.
func TestReorderValidationRunsInsideTransaction(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "TxReorderList")
	a := makeShelfFixture(t, db, "TxReorderA", list.ID, 1)
	b := makeShelfFixture(t, db, "TxReorderB", list.ID, 2)

	var sawPluck, pluckInTx bool
	cb := db.Callback().Query().After("gorm:query")
	if err := cb.Register("test:reorder_pluck_connection", func(q *gorm.DB) {
		sql := q.Statement.SQL.String()
		if !strings.HasPrefix(sql, "SELECT `id` FROM `shelves`") {
			return
		}
		sawPluck = true
		_, pluckInTx = q.Statement.ConnPool.(*dbsql.Tx)
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}
	defer cb.Remove("test:reorder_pluck_connection")

	status, body := callShelfHandler(t, handleReorderShelves(db), "POST", "/api/shelves/reorder",
		map[string]interface{}{"listId": list.ID, "shelfIds": []uint{b.ID, a.ID}}, "")
	if status != http.StatusOK {
		t.Fatalf("expected 200 reorder, got %d: %s", status, body)
	}
	if !sawPluck {
		t.Fatal("membership pluck query was not observed")
	}
	if !pluckInTx {
		t.Fatal("membership pluck ran outside the transaction (validation is still racy)")
	}
}

// Behavioural race simulation: a shelf created by another connection after
// the in-tx pluck but before the updates must NOT let the stale order be
// accepted as 200 (old code returned 200 and renumbered the stale set).
func TestReorderDoesNotAcceptStaleSetAfterConcurrentCreate(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "RaceReorderList")
	a := makeShelfFixture(t, db, "RaceReorderA", list.ID, 1)
	b := makeShelfFixture(t, db, "RaceReorderB", list.ID, 2)
	aux := openShelvesAuxDB(t)

	var fired bool
	cb := db.Callback().Query().After("gorm:query")
	if err := cb.Register("test:create_shelf_after_reorder_pluck", func(q *gorm.DB) {
		sql := q.Statement.SQL.String()
		if fired || !strings.HasPrefix(sql, "SELECT `id` FROM `shelves`") {
			return
		}
		fired = true
		// Concurrent create committing after the pluck read its snapshot.
		if err := aux.Create(&Shelf{Name: uniqueShelfTestName("RaceReorderC"), ListID: list.ID, Position: 3}).Error; err != nil {
			q.AddError(err)
		}
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}
	defer cb.Remove("test:create_shelf_after_reorder_pluck")

	status, body := callShelfHandler(t, handleReorderShelves(db), "POST", "/api/shelves/reorder",
		map[string]interface{}{"listId": list.ID, "shelfIds": []uint{b.ID, a.ID}}, "")
	if status == http.StatusOK {
		t.Fatalf("stale reorder was accepted (200) despite concurrent shelf create: %s", body)
	}
	if !fired {
		t.Fatal("concurrent-create callback did not fire")
	}

	var gotA, gotB Shelf
	if err := db.First(&gotA, a.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.First(&gotB, b.ID).Error; err != nil {
		t.Fatal(err)
	}
	if gotA.Position != 1 || gotB.Position != 2 {
		t.Fatalf("rejected reorder must leave positions untouched: A=%d B=%d, want 1,2", gotA.Position, gotB.Position)
	}
	var shelfCount int64
	if err := db.Model(&Shelf{}).Where("list_id = ?", list.ID).Count(&shelfCount).Error; err != nil {
		t.Fatal(err)
	}
	if shelfCount != 3 {
		t.Fatalf("concurrent shelf should exist alongside the originals, got %d shelves", shelfCount)
	}
}

// ── F13: list update RowsAffected → 404 ─────────────────────────────────

// Rename racing a delete: old code returned 200 and wrote a list_update
// audit row for a vanished list; new code returns 404 and writes none.
func TestUpdateListRowsAffectedZeroReturns404(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "UpdateList404")
	aux := openShelvesAuxDB(t)

	var fired bool
	cb := db.Callback().Query().After("gorm:query")
	if err := cb.Register("test:delete_list_after_update_lookup", func(q *gorm.DB) {
		sql := q.Statement.SQL.String()
		if fired || !strings.Contains(sql, "FROM `lists`") {
			return
		}
		fired = true
		if err := aux.Exec("DELETE FROM lists WHERE id = ?", list.ID).Error; err != nil {
			q.AddError(err)
		}
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}
	defer cb.Remove("test:delete_list_after_update_lookup")

	status, body := callShelfHandler(t, handleUpdateList(db), "PATCH",
		fmt.Sprintf("/api/lists/%d", list.ID), map[string]interface{}{"name": "Should Not Land"}, fmt.Sprint(list.ID))
	if status != http.StatusNotFound {
		t.Fatalf("expected 404 when list vanished before UPDATE, got %d: %s", status, body)
	}
	var errBody map[string]string
	decodeShelfBody(t, body, &errBody)
	if errBody["error"] != "list not found" {
		t.Fatalf("error = %q, want 'list not found'", errBody["error"])
	}

	var auditCount int64
	if err := db.Model(&AuditLog{}).Where("action = ? AND entity_id = ?", "list_update", list.ID).Count(&auditCount).Error; err != nil {
		t.Fatal(err)
	}
	if auditCount != 0 {
		t.Fatalf("expected no list_update audit row for vanished list, got %d", auditCount)
	}
}
