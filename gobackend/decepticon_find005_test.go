package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"gorm.io/gorm"
)

// ── FIND-005: 9999 count ceiling on every count-increasing path ─────────

const find005CountMsg = "count must be 0–9999"

func find005ItemShelfCount(t *testing.T, db *gorm.DB, itemID, shelfID uint) int {
	t.Helper()
	var row ItemShelf
	if err := db.Where("item_id = ? AND shelf_id = ?", itemID, shelfID).First(&row).Error; err != nil {
		t.Fatalf("lookup item_shelf (%d, %d): %v", itemID, shelfID, err)
	}
	return row.Count
}

func find005CreateItem(t *testing.T, ts *httptest.Server, name, barcode string, qty int, shelfID uint) Item {
	t.Helper()
	body := map[string]interface{}{"name": name, "quantity": qty, "shelfId": shelfID}
	if barcode != "" {
		body["barcode"] = barcode
	}
	resp := doJSON(t, ts, "POST", "/api/item/create", body, true)
	if resp.StatusCode != http.StatusCreated {
		resp.Body.Close()
		t.Fatalf("create item: expected 201, got %d", resp.StatusCode)
	}
	var item Item
	decodeJSON(t, resp, &item)
	if len(item.Shelves) != 1 {
		t.Fatalf("create item: expected 1 shelf row, got %+v", item.Shelves)
	}
	return item
}

func find005SetCount(t *testing.T, ts *httptest.Server, itemShelfID uint, count int) {
	t.Helper()
	resp := doJSON(t, ts, "PATCH", fmt.Sprintf("/api/item-shelf/%d", itemShelfID),
		map[string]interface{}{"count": count}, true)
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		t.Fatalf("PATCH count=%d: expected 200, got %d", count, resp.StatusCode)
	}
	resp.Body.Close()
}

func find005ExpectError(t *testing.T, resp *http.Response, wantStatus int, wantMsg string) {
	t.Helper()
	if resp.StatusCode != wantStatus {
		resp.Body.Close()
		t.Fatalf("expected %d, got %d", wantStatus, resp.StatusCode)
	}
	var body map[string]string
	decodeJSON(t, resp, &body)
	if body["error"] != wantMsg {
		t.Fatalf("error = %q, want %q", body["error"], wantMsg)
	}
}

func TestFind005ScanIncrementOverCeilingRejected(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()
	db := OpenDB()

	item := find005CreateItem(t, ts, "F005 Scan Ceiling", "F005-SCAN-1", 1, 1)
	find005SetCount(t, ts, item.Shelves[0].ID, 9996)

	resp := doJSON(t, ts, "POST", "/api/item/scan", map[string]interface{}{
		"barcode": "F005-SCAN-1", "quantity": 5, "mode": "increment", "shelfId": 1,
	}, true)
	find005ExpectError(t, resp, http.StatusBadRequest, find005CountMsg)

	if got := find005ItemShelfCount(t, db, item.ID, 1); got != 9996 {
		t.Fatalf("count changed after rejected increment: got %d, want 9996", got)
	}
}

func TestFind005ScanIncrementExactBoundary(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()
	db := OpenDB()

	item := find005CreateItem(t, ts, "F005 Scan Boundary", "F005-BND-1", 1, 1)
	find005SetCount(t, ts, item.Shelves[0].ID, 9995)

	// 9995 + 4 = 9999 lands exactly on the ceiling and must succeed.
	resp := doJSON(t, ts, "POST", "/api/item/scan", map[string]interface{}{
		"barcode": "F005-BND-1", "quantity": 4, "mode": "increment", "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		t.Fatalf("scan to exact ceiling: expected 200, got %d", resp.StatusCode)
	}
	resp.Body.Close()
	if got := find005ItemShelfCount(t, db, item.ID, 1); got != 9999 {
		t.Fatalf("count after 9995+4 = %d, want 9999", got)
	}

	// One more increment must be rejected and leave 9999 intact.
	resp = doJSON(t, ts, "POST", "/api/item/scan", map[string]interface{}{
		"barcode": "F005-BND-1", "quantity": 1, "mode": "increment", "shelfId": 1,
	}, true)
	find005ExpectError(t, resp, http.StatusBadRequest, find005CountMsg)
	if got := find005ItemShelfCount(t, db, item.ID, 1); got != 9999 {
		t.Fatalf("count after rejected +1 = %d, want 9999", got)
	}
}

func TestFind005RestockOverCeilingRejected(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()
	db := OpenDB()

	item := find005CreateItem(t, ts, "F005 Restock Ceiling", "", 1, 1)
	find005SetCount(t, ts, item.Shelves[0].ID, 9996)

	resp := doJSON(t, ts, "POST", "/api/item/restock", map[string]interface{}{
		"itemId": item.ID, "quantity": 5, "shelfId": 1,
	}, true)
	find005ExpectError(t, resp, http.StatusBadRequest, find005CountMsg)

	if got := find005ItemShelfCount(t, db, item.ID, 1); got != 9996 {
		t.Fatalf("count changed after rejected restock: got %d, want 9996", got)
	}
}

func TestFind005MoveTargetOverCeilingRejected(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()
	db := OpenDB()

	resp := doJSON(t, ts, "POST", "/api/shelves", map[string]interface{}{
		"name": uniqueShelfTestName("F005 Move Target"), "listId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		resp.Body.Close()
		t.Fatalf("create shelf: expected 201, got %d", resp.StatusCode)
	}
	var targetShelf Shelf
	decodeJSON(t, resp, &targetShelf)

	item := find005CreateItem(t, ts, "F005 Move Ceiling", "", 9990, 1)

	// Move 5 onto the fresh shelf so the target row exists with count 5.
	resp = doJSON(t, ts, "POST", "/api/item-shelf/move", map[string]interface{}{
		"itemId": item.ID, "sourceShelfId": 1, "targetShelfId": targetShelf.ID, "quantity": 5,
	}, true)
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		t.Fatalf("initial move: expected 200, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	var targetRow ItemShelf
	if err := db.Where("item_id = ? AND shelf_id = ?", item.ID, targetShelf.ID).First(&targetRow).Error; err != nil {
		t.Fatalf("lookup target row: %v", err)
	}
	find005SetCount(t, ts, targetRow.ID, 9996)

	// Source has 9985; moving 5 would push the target to 10001.
	resp = doJSON(t, ts, "POST", "/api/item-shelf/move", map[string]interface{}{
		"itemId": item.ID, "sourceShelfId": 1, "targetShelfId": targetShelf.ID, "quantity": 5,
	}, true)
	find005ExpectError(t, resp, http.StatusBadRequest, find005CountMsg)

	if got := find005ItemShelfCount(t, db, item.ID, 1); got != 9985 {
		t.Fatalf("source count changed after rejected move: got %d, want 9985", got)
	}
	if got := find005ItemShelfCount(t, db, item.ID, targetShelf.ID); got != 9996 {
		t.Fatalf("target count changed after rejected move: got %d, want 9996", got)
	}
}

func TestFind005DirectPatchCount10000StillRejected(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()
	db := OpenDB()

	item := find005CreateItem(t, ts, "F005 Patch Ceiling", "", 1, 1)

	resp := doJSON(t, ts, "PATCH", fmt.Sprintf("/api/item-shelf/%d", item.Shelves[0].ID),
		map[string]interface{}{"count": 10000}, true)
	find005ExpectError(t, resp, http.StatusBadRequest, find005CountMsg)

	if got := find005ItemShelfCount(t, db, item.ID, 1); got != 1 {
		t.Fatalf("count changed after rejected PATCH: got %d, want 1", got)
	}
}

func TestFind005OverDecrementStill409(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()
	db := OpenDB()

	item := find005CreateItem(t, ts, "F005 Decrement", "F005-DEC-1", 2, 1)

	resp := doJSON(t, ts, "POST", "/api/item/scan", map[string]interface{}{
		"barcode": "F005-DEC-1", "quantity": 3, "mode": "decrement", "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusConflict {
		resp.Body.Close()
		t.Fatalf("over-decrement: expected 409, got %d", resp.StatusCode)
	}
	var body map[string]string
	decodeJSON(t, resp, &body)
	if !strings.HasPrefix(body["error"], "insufficient count") {
		t.Fatalf("over-decrement error = %q, want insufficient count prefix", body["error"])
	}
	if got := find005ItemShelfCount(t, db, item.ID, 1); got != 2 {
		t.Fatalf("count changed after rejected decrement: got %d, want 2", got)
	}
}

// Deleting a shelf merges its counts into the list's default shelf — a
// count-increasing write found during the FIND-005 audit. The merge must
// respect the same ceiling and roll the delete back when it would overflow.
func TestFind005DeleteShelfMergeCeilingRejected(t *testing.T) {
	db := OpenDB()
	list := makeShelfListFixture(t, db, "F005MergeList")
	def := makeShelfFixture(t, db, "F005MergeDefault", list.ID, 1)
	other := makeShelfFixture(t, db, "F005MergeOther", list.ID, 2)

	it := Item{Name: uniqueShelfTestName("F005MergeItem")}
	if err := db.Create(&it).Error; err != nil {
		t.Fatalf("create item: %v", err)
	}
	if err := db.Create(&ItemShelf{ItemID: it.ID, ShelfID: def.ID, Count: 9996}).Error; err != nil {
		t.Fatalf("create default row: %v", err)
	}
	if err := db.Create(&ItemShelf{ItemID: it.ID, ShelfID: other.ID, Count: 5}).Error; err != nil {
		t.Fatalf("create other row: %v", err)
	}

	status, body := callShelfHandler(t, handleDeleteShelf(db), "DELETE",
		fmt.Sprintf("/api/shelf/%d", other.ID), nil, fmt.Sprint(other.ID))
	if status != http.StatusBadRequest {
		t.Fatalf("expected 400 when merge would exceed ceiling, got %d: %s", status, body)
	}
	var errBody map[string]string
	if err := json.Unmarshal(body, &errBody); err != nil {
		t.Fatalf("decode error body %q: %v", body, err)
	}
	if errBody["error"] != find005CountMsg {
		t.Fatalf("error = %q, want %q", errBody["error"], find005CountMsg)
	}

	var still Shelf
	if err := db.First(&still, other.ID).Error; err != nil {
		t.Fatalf("shelf must survive rejected delete: %v", err)
	}
	if got := find005ItemShelfCount(t, db, it.ID, def.ID); got != 9996 {
		t.Fatalf("default shelf count = %d, want 9996", got)
	}
	if got := find005ItemShelfCount(t, db, it.ID, other.ID); got != 5 {
		t.Fatalf("deleted-shelf row count = %d, want 5", got)
	}
}
