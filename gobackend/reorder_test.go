package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// ── Helpers ─────────────────────────────────────────────────────────────

func uniqueShelfTestName(prefix string) string {
	return fmt.Sprintf("%s-%d", prefix, time.Now().UnixNano())
}

func createTestList(t *testing.T, ts *httptest.Server, prefix string) List {
	t.Helper()
	resp := doJSON(t, ts, "POST", "/api/lists", map[string]interface{}{
		"name": uniqueShelfTestName(prefix),
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create list: expected 201, got %d", resp.StatusCode)
	}
	var l List
	decodeJSON(t, resp, &l)
	return l
}

func createTestShelf(t *testing.T, ts *httptest.Server, prefix string, listID uint) Shelf {
	t.Helper()
	resp := doJSON(t, ts, "POST", "/api/shelves", map[string]interface{}{
		"name": uniqueShelfTestName(prefix), "listId": listID,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create shelf on list %d: expected 201, got %d", listID, resp.StatusCode)
	}
	var s Shelf
	decodeJSON(t, resp, &s)
	return s
}

func listShelvesViaAPI(t *testing.T, ts *httptest.Server, listID uint) []Shelf {
	t.Helper()
	resp := doJSON(t, ts, "GET", fmt.Sprintf("/api/shelves?listId=%d", listID), nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list shelves: expected 200, got %d", resp.StatusCode)
	}
	var shelves []Shelf
	decodeJSON(t, resp, &shelves)
	return shelves
}

func shelfIDs(shelves []Shelf) []uint {
	ids := make([]uint, len(shelves))
	for i, s := range shelves {
		ids[i] = s.ID
	}
	return ids
}

func assertShelfOrder(t *testing.T, got []Shelf, want []uint) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("expected %d shelves, got %d: %+v", len(want), len(got), got)
	}
	for i := range want {
		if got[i].ID != want[i] {
			t.Fatalf("shelf order = %v, want %v (full: %+v)", shelfIDs(got), want, got)
		}
	}
}

// ── Boot backfill ───────────────────────────────────────────────────────

// TestShelfPositionBackfillIdempotent pins the boot migration: position = id
// for rows that predate the column (position 0), and never again after that —
// a later boot must preserve a user-chosen arrangement.
func TestShelfPositionBackfillIdempotent(t *testing.T) {
	tmp := t.TempDir()
	prev := os.Getenv("DB_PATH")
	os.Setenv("DB_PATH", filepath.Join(tmp, "freezer.db"))
	defer os.Setenv("DB_PATH", prev)

	// First boot seeds list 1 / Shelf 1 and backfills the seeded row.
	db := OpenDB()
	var seeded Shelf
	if err := db.First(&seeded, DefaultShelfID).Error; err != nil {
		t.Fatalf("load seeded shelf: %v", err)
	}
	if seeded.Position != int(seeded.ID) {
		t.Fatalf("seeded shelf position = %d, want id %d", seeded.Position, seeded.ID)
	}

	// Two shelves in the pre-column state (position stays 0 because only the
	// create handler assigns MAX+1).
	legacyA := Shelf{Name: "Legacy A", ListID: DefaultListID}
	legacyB := Shelf{Name: "Legacy B", ListID: DefaultListID}
	for _, s := range []*Shelf{&legacyA, &legacyB} {
		if err := db.Create(s).Error; err != nil {
			t.Fatalf("create legacy shelf: %v", err)
		}
		if s.Position != 0 {
			t.Fatalf("legacy fixture position = %d, want 0", s.Position)
		}
	}
	sqlDB, _ := db.DB()
	if err := sqlDB.Close(); err != nil {
		t.Fatalf("close first boot db: %v", err)
	}

	// Second boot: 0 → id, while the already-backfilled row is untouched.
	db2 := OpenDB()
	for _, want := range []Shelf{legacyA, legacyB} {
		var got Shelf
		if err := db2.First(&got, want.ID).Error; err != nil {
			t.Fatalf("load legacy shelf %d: %v", want.ID, err)
		}
		if got.Position != int(got.ID) {
			t.Fatalf("backfill left shelf %d at position %d, want %d", got.ID, got.Position, got.ID)
		}
	}

	// A user arrangement is non-zero. The next boot must be a no-op: the
	// backfill keys on the 0 sentinel, not on "position != id".
	if err := db2.Model(&Shelf{}).Where("id = ?", legacyA.ID).Update("position", 7).Error; err != nil {
		t.Fatalf("set user position: %v", err)
	}
	sqlDB2, _ := db2.DB()
	if err := sqlDB2.Close(); err != nil {
		t.Fatalf("close second boot db: %v", err)
	}

	db3 := OpenDB()
	var kept Shelf
	if err := db3.First(&kept, legacyA.ID).Error; err != nil {
		t.Fatalf("load shelf after third boot: %v", err)
	}
	if kept.Position != 7 {
		t.Fatalf("third boot overwrote user position: got %d, want 7", kept.Position)
	}
	var untouched Shelf
	if err := db3.First(&untouched, legacyB.ID).Error; err != nil {
		t.Fatalf("load second legacy shelf: %v", err)
	}
	if untouched.Position != int(untouched.ID) {
		t.Fatalf("third boot changed backfilled position: got %d, want %d", untouched.Position, untouched.ID)
	}
	sqlDB3, _ := db3.DB()
	if err := sqlDB3.Close(); err != nil {
		t.Fatalf("close third boot db: %v", err)
	}
}

// ── Create appends MAX+1, independently per list ────────────────────────

func TestCreateShelfAppendsPositionPerList(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	listA := createTestList(t, ts, "PosListA")
	listB := createTestList(t, ts, "PosListB")

	a1 := createTestShelf(t, ts, "A1", listA.ID)
	a2 := createTestShelf(t, ts, "A2", listA.ID)
	b1 := createTestShelf(t, ts, "B1", listB.ID)
	if a1.Position != 1 || a2.Position != 2 {
		t.Fatalf("list A positions = %d,%d, want 1,2", a1.Position, a2.Position)
	}
	if b1.Position != 1 {
		t.Fatalf("list B first position = %d, want 1 (independent of list A)", b1.Position)
	}

	// Appending after a reorder still lands at MAX+1, not at count+1.
	resp := doJSON(t, ts, "POST", "/api/shelves/reorder", map[string]interface{}{
		"listId": listA.ID, "shelfIds": []uint{a2.ID, a1.ID},
	}, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reorder: expected 200, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	a3 := createTestShelf(t, ts, "A3", listA.ID)
	if a3.Position != 3 {
		t.Fatalf("append after reorder position = %d, want 3", a3.Position)
	}
}

// ── List ordering ───────────────────────────────────────────────────────

func TestListShelvesOrdersByPosition(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	list := createTestList(t, ts, "OrderList")
	a := createTestShelf(t, ts, "Shelf A", list.ID)
	b := createTestShelf(t, ts, "Shelf B", list.ID)
	c := createTestShelf(t, ts, "Shelf C", list.ID)

	// Put B first, C second, A last — neither id order nor creation order.
	db := OpenDB()
	for id, pos := range map[uint]int{a.ID: 3, b.ID: 1, c.ID: 2} {
		if err := db.Model(&Shelf{}).Where("id = ?", id).Update("position", pos).Error; err != nil {
			t.Fatalf("set shelf %d position: %v", id, err)
		}
	}

	got := listShelvesViaAPI(t, ts, list.ID)
	assertShelfOrder(t, got, []uint{b.ID, c.ID, a.ID})
	for i := 1; i < len(got); i++ {
		if got[i].Position < got[i-1].Position {
			t.Fatalf("positions not ascending: %+v", got)
		}
	}
}

// TestListShelvesWithoutListIDDoesNotInterleave pins the list_id-leading
// sort: without it, every list's position-1 shelf would be adjacent.
func TestListShelvesWithoutListIDDoesNotInterleave(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	listOne := createTestList(t, ts, "GroupOne")
	listTwo := createTestList(t, ts, "GroupTwo")
	for i := 0; i < 2; i++ {
		createTestShelf(t, ts, fmt.Sprintf("One-%d", i), listOne.ID)
		createTestShelf(t, ts, fmt.Sprintf("Two-%d", i), listTwo.ID)
	}

	resp := doJSON(t, ts, "GET", "/api/shelves", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list all shelves: expected 200, got %d", resp.StatusCode)
	}
	var all []Shelf
	decodeJSON(t, resp, &all)

	seenOne, seenTwo := false, false
	for i, s := range all {
		if s.ListID == listOne.ID {
			seenOne = true
		}
		if s.ListID == listTwo.ID {
			seenTwo = true
		}
		if i == 0 {
			continue
		}
		if s.ListID < all[i-1].ListID {
			t.Fatalf("list_id not ascending at %d: %d then %d", i, all[i-1].ListID, s.ListID)
		}
		if s.ListID == all[i-1].ListID && s.Position < all[i-1].Position {
			t.Fatalf("position not ascending within list %d at %d: %d then %d",
				s.ListID, i, all[i-1].Position, s.Position)
		}
	}
	if !seenOne || !seenTwo {
		t.Fatalf("expected both test lists in response (one=%v two=%v)", seenOne, seenTwo)
	}
}

// ── Reorder ────────────────────────────────────────────────────────────

func TestReorderShelvesPersistsOrder(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	list := createTestList(t, ts, "ReorderList")
	a := createTestShelf(t, ts, "RA", list.ID)
	b := createTestShelf(t, ts, "RB", list.ID)
	c := createTestShelf(t, ts, "RC", list.ID)

	resp := doJSON(t, ts, "POST", "/api/shelves/reorder", map[string]interface{}{
		"listId": list.ID, "shelfIds": []uint{c.ID, a.ID, b.ID},
	}, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reorder: expected 200, got %d", resp.StatusCode)
	}
	var ordered []Shelf
	decodeJSON(t, resp, &ordered)
	assertShelfOrder(t, ordered, []uint{c.ID, a.ID, b.ID})
	for i, s := range ordered {
		if s.Position != i+1 {
			t.Fatalf("position at index %d = %d, want %d (1-based: 0 is the backfill sentinel)",
				i, s.Position, i+1)
		}
	}

	// Persisted, not just echoed: a fresh GET returns the same order.
	assertShelfOrder(t, listShelvesViaAPI(t, ts, list.ID), []uint{c.ID, a.ID, b.ID})

	// Deliberate no-audit: reordering is cosmetic, so neither the audit log
	// nor the shelf audit trail may gain a row.
	db := OpenDB()
	var reorderAudits int64
	if err := db.Model(&AuditLog{}).Where("action = ?", "shelf_reorder").Count(&reorderAudits).Error; err != nil {
		t.Fatalf("count audit log: %v", err)
	}
	if reorderAudits != 0 {
		t.Fatalf("reorder wrote %d audit log rows, want 0", reorderAudits)
	}
	for _, s := range []Shelf{a, b, c} {
		var shelfAudits []ShelfAudit
		if err := db.Where("shelf_id = ?", s.ID).Find(&shelfAudits).Error; err != nil {
			t.Fatalf("load shelf audits for %d: %v", s.ID, err)
		}
		if len(shelfAudits) != 1 || shelfAudits[0].Action != "created" {
			t.Fatalf("shelf %d audit rows = %+v, want just the 'created' row", s.ID, shelfAudits)
		}
	}
}

func TestReorderShelvesRejectsInvalidOrder(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	list := createTestList(t, ts, "RejectList")
	a := createTestShelf(t, ts, "JA", list.ID)
	b := createTestShelf(t, ts, "JB", list.ID)
	c := createTestShelf(t, ts, "JC", list.ID)
	otherList := createTestList(t, ts, "RejectOther")
	foreign := createTestShelf(t, ts, "JForeign", otherList.ID)

	cases := []struct {
		name    string
		listID  uint
		shelfID []uint
	}{
		{"zero list id", 0, []uint{a.ID, b.ID, c.ID}},
		{"missing list", 999999999, []uint{a.ID, b.ID, c.ID}},
		{"empty shelf ids", list.ID, []uint{}},
		{"duplicate id", list.ID, []uint{a.ID, a.ID, c.ID}},
		{"id from another list", list.ID, []uint{a.ID, b.ID, foreign.ID}},
		{"missing shelf id", list.ID, []uint{a.ID, b.ID}},
		{"unknown extra id", list.ID, []uint{a.ID, b.ID, c.ID, 999999999}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Setup plus the case table can exceed the 10-token burst.
			clearRateLimiters()
			resp := doJSON(t, ts, "POST", "/api/shelves/reorder", map[string]interface{}{
				"listId": tc.listID, "shelfIds": tc.shelfID,
			}, true)
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d", resp.StatusCode)
			}
			var body map[string]string
			decodeJSON(t, resp, &body)
			if body["error"] != "invalid shelf order" {
				t.Fatalf("error = %q, want 'invalid shelf order'", body["error"])
			}
		})
	}

	// Nothing may have moved: every failed request left the order alone.
	assertShelfOrder(t, listShelvesViaAPI(t, ts, list.ID), []uint{a.ID, b.ID, c.ID})
}

// ── Delete merge target ────────────────────────────────────────────────

// TestDeleteShelfMergesIntoLowestPosition verifies the merge target is the
// shelf the user sees first, not the oldest row: reorder makes C first, then
// deleting B must move B's items onto C.
func TestDeleteShelfMergesIntoLowestPosition(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	list := createTestList(t, ts, "MergeList")
	a := createTestShelf(t, ts, "MA", list.ID)
	b := createTestShelf(t, ts, "MB", list.ID)
	c := createTestShelf(t, ts, "MC", list.ID)

	resp := doJSON(t, ts, "POST", "/api/shelves/reorder", map[string]interface{}{
		"listId": list.ID, "shelfIds": []uint{c.ID, a.ID, b.ID},
	}, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("reorder: expected 200, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	barcode := uniqueShelfTestName("MERGE")
	resp = doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": "Merge Target Bait", "quantity": 2, "shelfId": b.ID, "barcode": barcode,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create item: expected 201, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	resp = doJSON(t, ts, "DELETE", fmt.Sprintf("/api/shelf/%d", b.ID), nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete shelf B: expected 200, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	resp = doJSON(t, ts, "GET", "/api/item/barcode/"+barcode, nil, true)
	var lookup struct {
		Found bool `json:"found"`
		Item  Item `json:"item"`
	}
	decodeJSON(t, resp, &lookup)
	if !lookup.Found {
		t.Fatal("item vanished after shelf delete")
	}
	onC, onA := false, false
	for _, row := range lookup.Item.Shelves {
		if row.ShelfID == c.ID {
			onC = true
		}
		if row.ShelfID == a.ID {
			onA = true
		}
	}
	if !onC || onA {
		t.Fatalf("item shelves = %+v, want merged onto first shelf %d (not %d)", lookup.Item.Shelves, c.ID, a.ID)
	}
}
