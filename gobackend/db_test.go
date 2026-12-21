package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

// TestLegacyCountMigrationIsOneTime guards the Aug 2026 regression where
// the boot migration re-materialized stale items.count values as phantom
// Shelf 1 rows for out-of-stock items on every restart. The fix: legacy
// counts are consumed (zeroed) after the first migration, so later boots
// can never re-materialize them.
func TestLegacyCountMigrationIsOneTime(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "freezer.db")

	prev := os.Getenv("DB_PATH")
	os.Setenv("DB_PATH", dbPath)
	defer os.Setenv("DB_PATH", prev)

	// Build a pre-shelves fixture: items with counts in the dead
	// items.count column (the current Item model no longer has Count, so
	// the column is added manually) and no item_shelves rows.
	legacy, err := gorm.Open(sqlite.Open(dbPath), &gorm.Config{})
	if err != nil {
		t.Fatalf("open fixture db: %v", err)
	}
	if err := legacy.AutoMigrate(&Item{}, &ItemBarcode{}, &Shelf{}, &ItemShelf{}, &User{}, &List{}, &ShelfAudit{}, &Session{}, &AuditLog{}); err != nil {
		t.Fatalf("fixture automigrate: %v", err)
	}
	// Production-schema class: the legacy count column carries DEFAULT 1.
	// The old DEFAULT 0 fixture masked the phantom-row regression for
	// items created after the first migration (GORM omits the column on
	// INSERT, so the DEFAULT is what fills count).
	if err := legacy.Exec("ALTER TABLE items ADD COLUMN count integer DEFAULT 1").Error; err != nil {
		t.Fatalf("add legacy count column: %v", err)
	}
	if err := legacy.Exec("ALTER TABLE items ADD COLUMN deleted integer DEFAULT 0").Error; err != nil {
		t.Fatalf("add legacy deleted column: %v", err)
	}
	pizza := Item{Name: "Legacy pizza"}
	ribs := Item{Name: "Legacy ribs"}
	gone := Item{Name: "Legacy deleted item"}
	if err := legacy.Create(&pizza).Error; err != nil {
		t.Fatalf("create pizza: %v", err)
	}
	if err := legacy.Create(&ribs).Error; err != nil {
		t.Fatalf("create ribs: %v", err)
	}
	if err := legacy.Create(&gone).Error; err != nil {
		t.Fatalf("create deleted item: %v", err)
	}
	if err := legacy.Exec("UPDATE items SET count = 3 WHERE id = ?", pizza.ID).Error; err != nil {
		t.Fatalf("set pizza count: %v", err)
	}
	if err := legacy.Exec("UPDATE items SET count = 5 WHERE id = ?", ribs.ID).Error; err != nil {
		t.Fatalf("set ribs count: %v", err)
	}
	if err := legacy.Exec("UPDATE items SET count = 2, deleted = 1 WHERE id = ?", gone.ID).Error; err != nil {
		t.Fatalf("set deleted item: %v", err)
	}
	lsql, _ := legacy.DB()
	if err := lsql.Close(); err != nil {
		t.Fatalf("close fixture: %v", err)
	}

	// First boot: legacy counts migrate onto Shelf 1, then are consumed.
	db := OpenDB()
	var rows []ItemShelf
	if err := db.Where("shelf_id = ?", 1).Find(&rows).Error; err != nil {
		t.Fatalf("query migrated rows: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("first boot: want 2 migrated rows, got %d: %+v", len(rows), rows)
	}
	counts := map[uint]int{}
	for _, r := range rows {
		counts[r.ItemID] = r.Count
	}
	if counts[pizza.ID] != 3 || counts[ribs.ID] != 5 {
		t.Fatalf("first boot counts wrong: %v", counts)
	}
	if _, ok := counts[gone.ID]; ok {
		t.Fatalf("deleted item got a shelf row: %+v", rows)
	}
	var stale []int
	if err := db.Raw("SELECT count FROM items WHERE count > 0").Scan(&stale).Error; err != nil {
		t.Fatalf("query stale counts: %v", err)
	}
	if len(stale) != 0 {
		t.Fatalf("legacy counts not consumed after first boot: %v", stale)
	}

	// The incident's pathological case: every item goes out of stock, so
	// item_shelves ends up empty. Old code re-created the phantom rows on
	// the next boot; the consumed counts must make this a permanent no-op.
	if err := db.Exec("DELETE FROM item_shelves").Error; err != nil {
		t.Fatalf("empty shelves: %v", err)
	}
	sqlDB, _ := db.DB()
	if err := sqlDB.Close(); err != nil {
		t.Fatalf("close first boot db: %v", err)
	}

	db2 := OpenDB()
	var rows2 []ItemShelf
	if err := db2.Find(&rows2).Error; err != nil {
		t.Fatalf("query second-boot rows: %v", err)
	}
	if len(rows2) != 0 {
		t.Fatalf("second boot re-created phantom rows: %+v", rows2)
	}
}

// TestLegacyCountDefaultDoesNotResurrectNewOutOfStockItems guards the
// phantom-row regression that survived the "consume count on boot" fix:
// production-schema databases keep items.count with DEFAULT 1, and GORM
// omits the column on INSERT (Item has no Count field), so an item created
// through handleCreate after the first migration silently starts at
// count=1. When that item later goes out of stock (its ItemShelf row is
// deleted by design at count 0), the next boot's INSERT..SELECT
// re-materialized it as a phantom Shelf 1 row. The insert-site zeroing in
// handleCreate is the durable fix; this test fails without it.
func TestLegacyCountDefaultDoesNotResurrectNewOutOfStockItems(t *testing.T) {
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "freezer.db")

	prev := os.Getenv("DB_PATH")
	os.Setenv("DB_PATH", dbPath)
	defer os.Setenv("DB_PATH", prev)

	// Legacy production-schema fixture: items.count DEFAULT 1.
	legacy, err := gorm.Open(sqlite.Open(dbPath), &gorm.Config{})
	if err != nil {
		t.Fatalf("open fixture db: %v", err)
	}
	if err := legacy.AutoMigrate(&Item{}, &ItemBarcode{}, &Shelf{}, &ItemShelf{}, &User{}, &List{}, &ShelfAudit{}, &Session{}, &AuditLog{}); err != nil {
		t.Fatalf("fixture automigrate: %v", err)
	}
	if err := legacy.Exec("ALTER TABLE items ADD COLUMN count integer DEFAULT 1").Error; err != nil {
		t.Fatalf("add legacy count column: %v", err)
	}
	if err := legacy.Exec("ALTER TABLE items ADD COLUMN deleted integer DEFAULT 0").Error; err != nil {
		t.Fatalf("add legacy deleted column: %v", err)
	}
	lsql, _ := legacy.DB()
	if err := lsql.Close(); err != nil {
		t.Fatalf("close fixture: %v", err)
	}

	// First boot: migration consumes the legacy schema (no legacy items).
	db := OpenDB()

	// Create an item through the real handler, like the API does.
	req := httptest.NewRequest(http.MethodPost, "/api/item/create",
		strings.NewReader(`{"name":"Fresh item","quantity":1,"shelfId":1}`))
	req.Header.Set("Content-Type", "application/json")
	req = req.WithContext(context.WithValue(req.Context(), userContextKey, AuthUser{UserID: 1, Name: "tester"}))
	rec := httptest.NewRecorder()
	handleCreate(db)(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create item: want 201, got %d (body=%s)", rec.Code, rec.Body.String())
	}
	var created Item
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode created item: %v (body=%s)", err, rec.Body.String())
	}
	if len(created.Shelves) != 1 {
		t.Fatalf("created item shelf rows = %d, want 1", len(created.Shelves))
	}

	// Simulate going out of stock: zero-count ItemShelf rows are deleted
	// by design, so the item has no item_shelves row at reboot.
	if err := db.Where("item_id = ?", created.ID).Delete(&ItemShelf{}).Error; err != nil {
		t.Fatalf("delete item shelf rows: %v", err)
	}
	sqlDB, _ := db.DB()
	if err := sqlDB.Close(); err != nil {
		t.Fatalf("close first boot db: %v", err)
	}

	// Second boot re-runs the legacy count migration against the same
	// legacy schema; a non-zero legacy count would re-materialize a
	// phantom Shelf 1 row here.
	db2 := OpenDB()
	var rows []ItemShelf
	if err := db2.Where("item_id = ?", created.ID).Find(&rows).Error; err != nil {
		t.Fatalf("query item shelf rows after second boot: %v", err)
	}
	if len(rows) != 0 {
		t.Fatalf("second boot re-created phantom rows for new out-of-stock item: %+v", rows)
	}
}

// TestOpenDBTranslatesDuplicateKeyErrors pins gorm.Config.TranslateError:
// the 409 branches in handleCreate/handleLinkBarcode match
// gorm.ErrDuplicatedKey, which GORM only returns when TranslateError is on.
// Without it the loser of a duplicate-barcode race carries a raw SQLite
// UNIQUE error and the client gets 500 instead of 409.
func TestOpenDBTranslatesDuplicateKeyErrors(t *testing.T) {
	tmp := t.TempDir()
	prev := os.Getenv("DB_PATH")
	os.Setenv("DB_PATH", filepath.Join(tmp, "freezer.db"))
	defer os.Setenv("DB_PATH", prev)

	db := OpenDB()
	item := Item{Name: "Duplicate barcode owner"}
	if err := db.Create(&item).Error; err != nil {
		t.Fatalf("create item: %v", err)
	}
	if err := db.Create(&ItemBarcode{ItemID: item.ID, Barcode: "DUP-TRANSLATE"}).Error; err != nil {
		t.Fatalf("create first barcode: %v", err)
	}
	err := db.Create(&ItemBarcode{ItemID: item.ID, Barcode: "DUP-TRANSLATE"}).Error
	if !errors.Is(err, gorm.ErrDuplicatedKey) {
		t.Fatalf("duplicate barcode create error = %v, want gorm.ErrDuplicatedKey", err)
	}
}

// TestOpenDBAppliesPragmas guards the Aug 2026 finding that the mattn-style
// DSN pragmas were silently discarded by the modernc driver, leaving the app
// on journal_mode=delete, busy_timeout=0, foreign_keys=OFF. The _pragma=
// syntax must actually take effect.
func TestOpenDBAppliesPragmas(t *testing.T) {
	tmp := t.TempDir()
	prev := os.Getenv("DB_PATH")
	os.Setenv("DB_PATH", filepath.Join(tmp, "freezer.db"))
	defer os.Setenv("DB_PATH", prev)

	db := OpenDB()

	var journalMode string
	if err := db.Raw("PRAGMA journal_mode").Scan(&journalMode).Error; err != nil {
		t.Fatalf("read journal_mode: %v", err)
	}
	if journalMode != "wal" {
		t.Fatalf("journal_mode = %q, want wal", journalMode)
	}
	var busyTimeout int
	if err := db.Raw("PRAGMA busy_timeout").Scan(&busyTimeout).Error; err != nil {
		t.Fatalf("read busy_timeout: %v", err)
	}
	if busyTimeout != 5000 {
		t.Fatalf("busy_timeout = %d, want 5000", busyTimeout)
	}
	var foreignKeys int
	if err := db.Raw("PRAGMA foreign_keys").Scan(&foreignKeys).Error; err != nil {
		t.Fatalf("read foreign_keys: %v", err)
	}
	if foreignKeys != 1 {
		t.Fatalf("foreign_keys = %d, want 1", foreignKeys)
	}
}

// TestShelfSeedIsIdentityBased guards the name-keyed seed bug: renaming
// "Shelf 1" used to make every boot re-create a phantom "Shelf 1". The
// seed must resolve the anchor shelf by ID and never resurrect renamed state.
func TestShelfSeedIsIdentityBased(t *testing.T) {
	tmp := t.TempDir()
	prev := os.Getenv("DB_PATH")
	os.Setenv("DB_PATH", filepath.Join(tmp, "freezer.db"))
	defer os.Setenv("DB_PATH", prev)

	db := OpenDB()
	if err := db.Model(&Shelf{}).Where("id = ?", DefaultShelfID).Update("name", "Top Drawer").Error; err != nil {
		t.Fatalf("rename shelf: %v", err)
	}
	sqlDB, _ := db.DB()
	if err := sqlDB.Close(); err != nil {
		t.Fatalf("close db: %v", err)
	}

	// Second boot must not resurrect a second "Shelf 1".
	db2 := OpenDB()
	var shelves []Shelf
	if err := db2.Where("list_id = ?", DefaultListID).Find(&shelves).Error; err != nil {
		t.Fatalf("list shelves: %v", err)
	}
	if len(shelves) != 1 {
		t.Fatalf("second boot created phantom shelves: %+v", shelves)
	}
	if shelves[0].ID != DefaultShelfID || shelves[0].Name != "Top Drawer" {
		t.Fatalf("anchor shelf changed across boot: %+v", shelves[0])
	}
}

// TestListSeedIsIdentityBased guards the renamed-list boot crash: the old
// FirstOrCreate condition (ID=1 AND name='Freezer') missed the renamed
// default list and re-attempted a doomed INSERT every boot — fatal once the
// error was checked. The seed must find by ID and preserve a renamed name.
func TestListSeedIsIdentityBased(t *testing.T) {
	tmp := t.TempDir()
	prev := os.Getenv("DB_PATH")
	os.Setenv("DB_PATH", filepath.Join(tmp, "freezer.db"))
	defer os.Setenv("DB_PATH", prev)

	db := OpenDB()
	if err := db.Model(&List{}).Where("id = ?", DefaultListID).Update("name", "Custom Name").Error; err != nil {
		t.Fatalf("rename list: %v", err)
	}
	sqlDB, _ := db.DB()
	if err := sqlDB.Close(); err != nil {
		t.Fatalf("close db: %v", err)
	}

	// Second boot must succeed (no UNIQUE re-insert) and keep the name.
	db2 := OpenDB()
	var l List
	if err := db2.First(&l, DefaultListID).Error; err != nil {
		t.Fatalf("default list missing after boot: %v", err)
	}
	if l.Name != "Custom Name" {
		t.Fatalf("renamed list clobbered by seed: %q", l.Name)
	}
}
