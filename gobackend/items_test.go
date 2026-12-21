package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"gorm.io/gorm"
)

// errInjectedReloadFailure stands in for a transient DB failure (SQLITE_BUSY,
// disk error) on the post-commit reload queries.
var errInjectedReloadFailure = errors.New("injected reload failure")

// itemsTestNewDB opens an isolated database for handler tests that inject
// failures/interleavings via GORM callbacks, so the package-shared test DB
// (and other tests' rows) are untouched. Same DB_PATH-swap pattern as
// db_test.go.
func itemsTestNewDB(t *testing.T) *gorm.DB {
	t.Helper()
	tmp := t.TempDir()
	prev := os.Getenv("DB_PATH")
	if err := os.Setenv("DB_PATH", filepath.Join(tmp, "freezer.db")); err != nil {
		t.Fatalf("set DB_PATH: %v", err)
	}
	defer os.Setenv("DB_PATH", prev)
	return OpenDB()
}

// itemsTestRequest builds a request with the AuthUser context that
// requireAuth would inject, so handlers can be invoked directly.
func itemsTestRequest(t *testing.T, method, target string, body any) *http.Request {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal request body: %v", err)
		}
		rdr = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, target, rdr)
	req.Header.Set("Content-Type", "application/json")
	return req.WithContext(context.WithValue(req.Context(), userContextKey, AuthUser{UserID: 1, Name: "tester"}))
}

func itemsTestCreateItem(t *testing.T, db *gorm.DB, name, barcode string, qty int, shelfID uint) Item {
	t.Helper()
	body := map[string]any{"name": name, "quantity": qty, "shelfId": shelfID}
	if barcode != "" {
		body["barcode"] = barcode
	}
	rec := httptest.NewRecorder()
	handleCreate(db)(rec, itemsTestRequest(t, http.MethodPost, "/api/item/create", body))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create item fixture: status %d body=%s", rec.Code, rec.Body.String())
	}
	var item Item
	if err := json.Unmarshal(rec.Body.Bytes(), &item); err != nil {
		t.Fatalf("decode created item: %v (body=%s)", err, rec.Body.String())
	}
	return item
}

// itemsTestDeleteItemRows hard-deletes an item (shelf rows, barcode rows,
// then the item) using raw SQL so it can run inside a GORM query callback
// without re-entering the callbacks under test. Emulates a concurrent
// handleHardDelete/handleDeleteList winning the race.
func itemsTestDeleteItemRows(t *testing.T, db *gorm.DB, itemID uint) {
	t.Helper()
	for _, stmt := range []string{
		"DELETE FROM item_shelves WHERE item_id = ?",
		"DELETE FROM item_barcodes WHERE item_id = ?",
		"DELETE FROM items WHERE id = ?",
	} {
		if err := db.Exec(stmt, itemID).Error; err != nil {
			t.Errorf("injected delete %q failed: %v", stmt, err)
			return
		}
	}
}

// ── F4: linkBarcode audits before the post-commit reload ───────────────

// TestLinkBarcodeAuditsBeforeReloadFailure pins the audit/reload ordering:
// the link commits inside the transaction, then the reload query fails
// (simulated SQLITE_BUSY/disk error). The handler must still return 500
// (reload failure is honest), but the committed link must have an
// AuditLog row. Old code audited after the reload, so a reload failure
// returned 500 with NO audit row.
func TestLinkBarcodeAuditsBeforeReloadFailure(t *testing.T) {
	db := itemsTestNewDB(t)
	item := itemsTestCreateItem(t, db, "Link Audit", "", 1, 1)

	armFailure := false
	if err := db.Callback().Create().After("gorm:create").Register("items_test:arm_link_reload_failure", func(tx *gorm.DB) {
		if tx.Error == nil && tx.Statement.Schema != nil && tx.Statement.Schema.Table == "item_barcodes" {
			armFailure = true
		}
	}); err != nil {
		t.Fatalf("register create callback: %v", err)
	}
	if err := db.Callback().Query().Before("gorm:query").Register("items_test:fail_link_reload", func(tx *gorm.DB) {
		if armFailure && tx.Statement.Schema != nil && tx.Statement.Schema.Table == "items" {
			tx.AddError(errInjectedReloadFailure)
		}
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}

	rec := httptest.NewRecorder()
	handleLinkBarcode(db)(rec, itemsTestRequest(t, http.MethodPost, "/api/item/link-barcode", map[string]any{
		"itemId":  item.ID,
		"barcode": "LINK-RELOAD-FAIL",
	}))
	armFailure = false

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on reload failure, got %d body=%s", rec.Code, rec.Body.String())
	}

	// The link itself committed before the reload failed.
	var links []ItemBarcode
	if err := db.Where("item_id = ? AND barcode = ?", item.ID, "LINK-RELOAD-FAIL").Find(&links).Error; err != nil {
		t.Fatalf("query linked barcode: %v", err)
	}
	if len(links) != 1 {
		t.Fatalf("expected 1 committed barcode link, got %d", len(links))
	}

	// ...and it must still be audited.
	var logs []AuditLog
	if err := db.Where("action = ? AND entity_id = ?", "link_barcode", item.ID).Find(&logs).Error; err != nil {
		t.Fatalf("query audit logs: %v", err)
	}
	if len(logs) != 1 {
		t.Fatalf("expected 1 link_barcode audit row despite reload failure, got %d", len(logs))
	}
	if logs[0].EntityName != "Link Audit" {
		t.Fatalf("audit entity_name = %q, want %q", logs[0].EntityName, "Link Audit")
	}
}

// ── F14: updateItem reload failure must not return 200 + stale item ────

// TestUpdateItemReloadFailureReturns500AndAudits: the rename commits, the
// reload query fails. The handler must return 500 "internal server error"
// (not 200 with the stale pre-update snapshot) and still write the audit
// row for the committed rename.
func TestUpdateItemReloadFailureReturns500AndAudits(t *testing.T) {
	db := itemsTestNewDB(t)
	item := itemsTestCreateItem(t, db, "Old Name", "", 1, 1)

	armFailure := false
	if err := db.Callback().Update().After("gorm:update").Register("items_test:arm_update_reload_failure", func(tx *gorm.DB) {
		if tx.Error == nil && tx.Statement.Schema != nil && tx.Statement.Schema.Table == "items" {
			armFailure = true
		}
	}); err != nil {
		t.Fatalf("register update callback: %v", err)
	}
	if err := db.Callback().Query().Before("gorm:query").Register("items_test:fail_update_reload", func(tx *gorm.DB) {
		if armFailure && tx.Statement.Schema != nil && tx.Statement.Schema.Table == "items" {
			tx.AddError(errInjectedReloadFailure)
		}
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}

	req := itemsTestRequest(t, http.MethodPatch, fmt.Sprintf("/api/item/%d", item.ID), map[string]any{
		"name": "New Name",
	})
	req.SetPathValue("id", strconv.FormatUint(uint64(item.ID), 10))
	rec := httptest.NewRecorder()
	handleUpdateItem(db)(rec, req)
	armFailure = false

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on reload failure, got %d body=%s", rec.Code, rec.Body.String())
	}
	var errBody map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
		t.Fatalf("decode error body: %v (body=%s)", err, rec.Body.String())
	}
	if errBody["error"] != "internal server error" {
		t.Fatalf("error = %q, want %q", errBody["error"], "internal server error")
	}

	// The rename committed even though the response failed.
	var stored Item
	if err := db.First(&stored, item.ID).Error; err != nil {
		t.Fatalf("reload stored item: %v", err)
	}
	if stored.Name != "New Name" {
		t.Fatalf("stored name = %q, want %q", stored.Name, "New Name")
	}

	// The audit row must still be written for the committed rename.
	var logs []AuditLog
	if err := db.Where("action = ? AND entity_id = ?", "update", item.ID).Find(&logs).Error; err != nil {
		t.Fatalf("query audit logs: %v", err)
	}
	if len(logs) != 1 {
		t.Fatalf("expected 1 update audit row, got %d", len(logs))
	}
	if logs[0].EntityName != "New Name" {
		t.Fatalf("audit entity_name = %q, want %q", logs[0].EntityName, "New Name")
	}
}

// ── F13: RowsAffected==0 on update/hard-delete -> 404 ──────────────────

// TestUpdateItemDeletedConcurrentlyReturns404: the item exists at the
// pre-lookup, then a concurrent hard/list delete removes it before the
// UPDATE. Without the RowsAffected check the handler returned 200 + an
// "update" audit row for a nonexistent item.
func TestUpdateItemDeletedConcurrentlyReturns404(t *testing.T) {
	db := itemsTestNewDB(t)
	item := itemsTestCreateItem(t, db, "Gone Before Update", "", 1, 1)

	deleted := false
	if err := db.Callback().Query().After("gorm:query").Register("items_test:delete_after_update_lookup", func(tx *gorm.DB) {
		if deleted || tx.Error != nil || tx.Statement.Schema == nil || tx.Statement.Schema.Table != "items" {
			return
		}
		deleted = true
		itemsTestDeleteItemRows(t, db, item.ID)
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}

	req := itemsTestRequest(t, http.MethodPatch, fmt.Sprintf("/api/item/%d", item.ID), map[string]any{
		"name": "Should Not Apply",
	})
	req.SetPathValue("id", strconv.FormatUint(uint64(item.ID), 10))
	rec := httptest.NewRecorder()
	handleUpdateItem(db)(rec, req)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when item vanished before UPDATE, got %d body=%s", rec.Code, rec.Body.String())
	}
	var errBody map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
		t.Fatalf("decode error body: %v (body=%s)", err, rec.Body.String())
	}
	if errBody["error"] != "item not found" {
		t.Fatalf("error = %q, want %q", errBody["error"], "item not found")
	}

	var logs []AuditLog
	if err := db.Where("action = ? AND entity_id = ?", "update", item.ID).Find(&logs).Error; err != nil {
		t.Fatalf("query audit logs: %v", err)
	}
	if len(logs) != 0 {
		t.Fatalf("expected no update audit row for a vanished item, got %d", len(logs))
	}
}

// TestHardDeleteDeletedConcurrentlyReturns404: a concurrent delete wins
// between the pre-lookup and the transaction. Without the RowsAffected
// check the handler returned 200 and wrote a duplicate hard_delete audit
// row for an item that was already gone.
func TestHardDeleteDeletedConcurrentlyReturns404(t *testing.T) {
	db := itemsTestNewDB(t)
	item := itemsTestCreateItem(t, db, "Gone Before Delete", "", 1, 1)

	deleted := false
	if err := db.Callback().Query().After("gorm:query").Register("items_test:delete_after_harddelete_lookup", func(tx *gorm.DB) {
		if deleted || tx.Error != nil || tx.Statement.Schema == nil || tx.Statement.Schema.Table != "items" {
			return
		}
		deleted = true
		itemsTestDeleteItemRows(t, db, item.ID)
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}

	req := itemsTestRequest(t, http.MethodDelete, fmt.Sprintf("/api/item/hard/%d", item.ID), nil)
	req.SetPathValue("id", strconv.FormatUint(uint64(item.ID), 10))
	rec := httptest.NewRecorder()
	handleHardDelete(db)(rec, req)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when item vanished before DELETE, got %d body=%s", rec.Code, rec.Body.String())
	}
	var errBody map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
		t.Fatalf("decode error body: %v (body=%s)", err, rec.Body.String())
	}
	if errBody["error"] != "item not found" {
		t.Fatalf("error = %q, want %q", errBody["error"], "item not found")
	}

	var logs []AuditLog
	if err := db.Where("action = ? AND entity_id = ?", "hard_delete", item.ID).Find(&logs).Error; err != nil {
		t.Fatalf("query audit logs: %v", err)
	}
	if len(logs) != 0 {
		t.Fatalf("expected no hard_delete audit row for an already-deleted item, got %d", len(logs))
	}
}

// ── F7: scan/restock re-verify the item INSIDE the transaction ─────────

// TestScanItemDeletedAfterLookupReturns404: the item is loaded before the
// transaction, then a concurrent hard/list delete removes it before BEGIN.
// The in-tx re-check must return 404 "item not found" — not a 500 from an
// FK violation (or an orphan ItemShelf row when foreign_keys is off).
func TestScanItemDeletedAfterLookupReturns404(t *testing.T) {
	db := itemsTestNewDB(t)
	item := itemsTestCreateItem(t, db, "Scan Race", "SCAN-RACE-1", 3, 1)

	deleted := false
	if err := db.Callback().Query().After("gorm:query").Register("items_test:delete_after_scan_lookup", func(tx *gorm.DB) {
		if deleted || tx.Error != nil || tx.Statement.Schema == nil || tx.Statement.Schema.Table != "items" {
			return
		}
		if !strings.Contains(tx.Statement.SQL.String(), "item_barcodes") {
			return
		}
		deleted = true
		itemsTestDeleteItemRows(t, db, item.ID)
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}

	rec := httptest.NewRecorder()
	handleScan(db)(rec, itemsTestRequest(t, http.MethodPost, "/api/item/scan", map[string]any{
		"barcode": "SCAN-RACE-1", "mode": "increment", "quantity": 1, "shelfId": 1,
	}))

	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when item vanished before scan tx, got %d body=%s", rec.Code, rec.Body.String())
	}
	var errBody map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
		t.Fatalf("decode error body: %v (body=%s)", err, rec.Body.String())
	}
	if errBody["error"] != "item not found" {
		t.Fatalf("error = %q, want %q", errBody["error"], "item not found")
	}

	// No dangling/orphan ItemShelf row and no audit row for the failed scan.
	var rows []ItemShelf
	if err := db.Where("item_id = ?", item.ID).Find(&rows).Error; err != nil {
		t.Fatalf("query item_shelves: %v", err)
	}
	if len(rows) != 0 {
		t.Fatalf("expected no ItemShelf rows for deleted item, got %+v", rows)
	}
	var logs []AuditLog
	if err := db.Where("action = ? AND entity_id = ?", "scan", item.ID).Find(&logs).Error; err != nil {
		t.Fatalf("query audit logs: %v", err)
	}
	if len(logs) != 0 {
		t.Fatalf("expected no scan audit row for failed tx, got %d", len(logs))
	}
}

// TestRestockItemDeletedAfterLookupReturns404 is the restock half of F7:
// the item is loaded before the transaction, a concurrent delete removes
// it before BEGIN, and the in-tx re-check must return 404 instead of the
// FK-violation 500 / orphan-row path.
func TestRestockItemDeletedAfterLookupReturns404(t *testing.T) {
	db := itemsTestNewDB(t)
	item := itemsTestCreateItem(t, db, "Restock Race", "", 3, 1)

	deleted := false
	if err := db.Callback().Query().After("gorm:query").Register("items_test:delete_after_restock_lookup", func(tx *gorm.DB) {
		if deleted || tx.Error != nil || tx.Statement.Schema == nil || tx.Statement.Schema.Table != "items" {
			return
		}
		deleted = true
		itemsTestDeleteItemRows(t, db, item.ID)
	}); err != nil {
		t.Fatalf("register query callback: %v", err)
	}

	rec := httptest.NewRecorder()
	handleRestock(db)(rec, itemsTestRequest(t, http.MethodPost, "/api/item/restock", map[string]any{
		"itemId": item.ID, "quantity": 2, "shelfId": 1,
	}))

	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when item vanished before restock tx, got %d body=%s", rec.Code, rec.Body.String())
	}
	var errBody map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
		t.Fatalf("decode error body: %v (body=%s)", err, rec.Body.String())
	}
	if errBody["error"] != "item not found" {
		t.Fatalf("error = %q, want %q", errBody["error"], "item not found")
	}

	var rows []ItemShelf
	if err := db.Where("item_id = ?", item.ID).Find(&rows).Error; err != nil {
		t.Fatalf("query item_shelves: %v", err)
	}
	if len(rows) != 0 {
		t.Fatalf("expected no ItemShelf rows for deleted item, got %+v", rows)
	}
	var logs []AuditLog
	if err := db.Where("action = ? AND entity_id = ?", "restock", item.ID).Find(&logs).Error; err != nil {
		t.Fatalf("query audit logs: %v", err)
	}
	if len(logs) != 0 {
		t.Fatalf("expected no restock audit row for failed tx, got %d", len(logs))
	}
}

// ── F11: bulk-delete reports distinct items, not ItemShelf rows ────────

// TestBulkDeleteCountsDistinctDeletedItems: item A sits on two shelves
// (two ItemShelf rows), item B on one, and the request also names a
// nonexistent id. The response and the audit text must both report 2
// (distinct items actually zeroed), not 3 rows and not 3 requested ids.
func TestBulkDeleteCountsDistinctDeletedItems(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	suffix := time.Now().UnixNano()

	resp := doJSON(t, ts, "POST", "/api/shelves", map[string]interface{}{
		"name": fmt.Sprintf("Bulk Shelf %d", suffix), "listId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create shelf fixture: expected 201, got %d", resp.StatusCode)
	}
	var shelf2 Shelf
	decodeJSON(t, resp, &shelf2)

	barcodeA := fmt.Sprintf("BULK-MULTI-%d", suffix)
	resp = doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": fmt.Sprintf("Bulk Multi %d", suffix), "barcode": barcodeA, "quantity": 2, "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create item A fixture: expected 201, got %d", resp.StatusCode)
	}
	var itemA Item
	decodeJSON(t, resp, &itemA)

	// Put item A on a second shelf: it now has TWO ItemShelf rows.
	resp = doJSON(t, ts, "POST", "/api/item/scan", map[string]interface{}{
		"barcode": barcodeA, "mode": "increment", "quantity": 1, "shelfId": shelf2.ID,
	}, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("scan onto second shelf: expected 200, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	resp = doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": fmt.Sprintf("Bulk Single %d", suffix), "quantity": 1, "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create item B fixture: expected 201, got %d", resp.StatusCode)
	}
	var itemB Item
	decodeJSON(t, resp, &itemB)

	resp = doJSON(t, ts, "POST", "/api/items/bulk-delete", map[string]interface{}{
		"ids": []uint{itemA.ID, itemB.ID, 999999},
	}, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("bulk delete: expected 200, got %d", resp.StatusCode)
	}
	var result map[string]interface{}
	decodeJSON(t, resp, &result)
	if got := int(result["deleted"].(float64)); got != 2 {
		t.Fatalf("deleted = %d, want 2 distinct items (item A had 2 shelf rows, nonexistent id ignored)", got)
	}

	db := OpenDB()
	for _, id := range []uint{itemA.ID, itemB.ID} {
		var n int64
		if err := db.Model(&ItemShelf{}).Where("item_id = ?", id).Count(&n).Error; err != nil {
			t.Fatalf("count item_shelves for %d: %v", id, err)
		}
		if n != 0 {
			t.Fatalf("item %d still has %d ItemShelf rows after bulk delete", id, n)
		}
	}

	// Audit text must reflect the real count, not len(requested ids).
	var logs []AuditLog
	if err := db.Where("action = ? AND entity_id = 0", "delete").Order("id DESC").Limit(1).Find(&logs).Error; err != nil {
		t.Fatalf("query audit logs: %v", err)
	}
	if len(logs) != 1 {
		t.Fatalf("expected 1 bulk delete audit row, got %d", len(logs))
	}
	if logs[0].EntityName != "2 items" {
		t.Fatalf("audit entity_name = %q, want %q", logs[0].EntityName, "2 items")
	}
}

// ── H2: GET /api/items?showOutOfStock=true includes zero-row items ─────

// TestListItemsShowOutOfStockIncludesZeroRowItems pins the real
// out-of-stock shape: decrementing to 0 DELETES the ItemShelf row, so the
// out-of-stock item has zero rows. It must be absent by default but present
// when showOutOfStock=true with empty shelves and its lastShelfId intact
// (the frontend places it via lastShelfId ?? 1). In-stock items with rows
// keep their shelf counts unchanged.
func TestListItemsShowOutOfStockIncludesZeroRowItems(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	suffix := time.Now().UnixNano()
	oosBarcode := fmt.Sprintf("OOS-ZERO-%d", suffix)
	resp := doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": fmt.Sprintf("Zero Row Item %d", suffix), "barcode": oosBarcode, "quantity": 1, "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create out-of-stock fixture: expected 201, got %d", resp.StatusCode)
	}
	var oos Item
	decodeJSON(t, resp, &oos)

	// Decrement to 0: the ItemShelf row is DELETED by design.
	resp = doJSON(t, ts, "POST", "/api/item/scan", map[string]interface{}{
		"barcode": oosBarcode, "mode": "decrement", "quantity": 1, "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("scan to zero: expected 200, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	db := OpenDB()
	var rowCount int64
	if err := db.Model(&ItemShelf{}).Where("item_id = ?", oos.ID).Count(&rowCount).Error; err != nil {
		t.Fatalf("count ItemShelf rows: %v", err)
	}
	if rowCount != 0 {
		t.Fatalf("precondition failed: expected 0 ItemShelf rows after decrement to 0, got %d", rowCount)
	}

	resp = doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": fmt.Sprintf("In Stock Item %d", suffix), "quantity": 4, "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create in-stock fixture: expected 201, got %d", resp.StatusCode)
	}
	var inStock Item
	decodeJSON(t, resp, &inStock)

	// Default response: zero-row out-of-stock item is hidden.
	req, _ := http.NewRequest("GET", ts.URL+"/api/items", nil)
	req.AddCookie(authCookie())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var defaultItems []Item
	decodeJSON(t, resp, &defaultItems)
	for _, it := range defaultItems {
		if it.ID == oos.ID {
			t.Fatalf("zero-row out-of-stock item %d should be hidden when showOutOfStock=false", oos.ID)
		}
	}

	// showOutOfStock=true: the zero-row item appears with empty shelves and
	// its lastShelfId; the in-stock item appears unchanged.
	req, _ = http.NewRequest("GET", ts.URL+"/api/items?showOutOfStock=true", nil)
	req.AddCookie(authCookie())
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var allItems []Item
	decodeJSON(t, resp, &allItems)

	var foundOOS *Item
	var foundInStock *Item
	for i := range allItems {
		switch allItems[i].ID {
		case oos.ID:
			foundOOS = &allItems[i]
		case inStock.ID:
			foundInStock = &allItems[i]
		}
	}
	if foundOOS == nil {
		t.Fatalf("zero-row out-of-stock item %d missing from showOutOfStock=true response", oos.ID)
	}
	if len(foundOOS.Shelves) != 0 {
		t.Fatalf("expected empty shelves for zero-row item, got %+v", foundOOS.Shelves)
	}
	if foundOOS.LastShelfID == nil || *foundOOS.LastShelfID != 1 {
		t.Fatalf("expected lastShelfId 1 preserved for zero-row item, got %v", foundOOS.LastShelfID)
	}
	if foundInStock == nil {
		t.Fatalf("in-stock item %d missing from showOutOfStock=true response", inStock.ID)
	}
	if len(foundInStock.Shelves) != 1 || foundInStock.Shelves[0].ShelfID != 1 || foundInStock.Shelves[0].Count != 4 {
		t.Fatalf("in-stock item shelves changed unexpectedly: %+v", foundInStock.Shelves)
	}
}
