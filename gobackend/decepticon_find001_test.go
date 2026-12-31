package main

import (
	"fmt"
	"net/http"
	"strconv"
	"testing"
)

// FIND-001: /api/item/{segment} used to mean "barcode" for GET/DELETE and
// "numeric id" for PATCH, so a barcode equal to an existing item id shadowed
// that id for GET/DELETE. Barcode routes now live under the static
// /api/item/barcode/ prefix, leaving /api/item/{id} purely numeric.

// TestFind001BarcodePrefixSeparatesNamespaces mirrors the FIND-001 repro:
// item B's barcode equals item A's numeric id. GET on the barcode path must
// resolve B; PATCH on the numeric-id path must update A with no cross-talk.
func TestFind001BarcodePrefixSeparatesNamespaces(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	resp := doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": "Find001 Item A", "barcode": "FIND001-A", "quantity": 2, "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create item A: expected 201, got %d", resp.StatusCode)
	}
	var itemA Item
	decodeJSON(t, resp, &itemA)

	// B's barcode collides with A's numeric id (the old shadowing trick).
	shadowBarcode := strconv.FormatUint(uint64(itemA.ID), 10)
	resp = doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": "Find001 Item B", "barcode": shadowBarcode, "quantity": 1, "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create item B (barcode %q): expected 201, got %d", shadowBarcode, resp.StatusCode)
	}
	var itemB Item
	decodeJSON(t, resp, &itemB)

	// GET on the barcode route resolves by barcode -> B.
	resp = doJSON(t, ts, "GET", "/api/item/barcode/"+shadowBarcode, nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("lookup barcode %q: expected 200, got %d", shadowBarcode, resp.StatusCode)
	}
	var lookup map[string]interface{}
	decodeJSON(t, resp, &lookup)
	if lookup["found"] != true {
		t.Fatalf("lookup barcode %q: expected found: true, got %v", shadowBarcode, lookup)
	}
	got := lookup["item"].(map[string]interface{})
	if gotID := uint(got["id"].(float64)); gotID != itemB.ID {
		t.Fatalf("lookup barcode %q returned item id %d, want B (id %d)", shadowBarcode, gotID, itemB.ID)
	}

	// PATCH on the numeric-id route updates A, not B.
	resp = doJSON(t, ts, "PATCH", fmt.Sprintf("/api/item/%d", itemA.ID), map[string]interface{}{
		"name": "Find001 Item A Renamed",
	}, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("patch item A: expected 200, got %d", resp.StatusCode)
	}
	var updated Item
	decodeJSON(t, resp, &updated)
	if updated.ID != itemA.ID || updated.Name != "Find001 Item A Renamed" {
		t.Fatalf("patch updated wrong item: %+v, want A (id %d) renamed", updated, itemA.ID)
	}
	var bAfter Item
	if err := OpenDB().First(&bAfter, itemB.ID).Error; err != nil {
		t.Fatalf("reload item B: %v", err)
	}
	if bAfter.Name != "Find001 Item B" {
		t.Fatalf("item B was modified by PATCH on item A's id: name=%q", bAfter.Name)
	}
}

// TestFind001OldBareBarcodeRouteGone pins that the old bare /api/item/{barcode}
// path no longer resolves by barcode (or by id) for GET/DELETE.
func TestFind001OldBareBarcodeRouteGone(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	resp := doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": "Find001 Bare Route", "barcode": "FIND001-BARE", "quantity": 1, "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create fixture: expected 201, got %d", resp.StatusCode)
	}
	var item Item
	decodeJSON(t, resp, &item)

	// Old bare GET route no longer matches the lookup handler; the GET /api/
	// catch-all answers 404 JSON.
	resp = doJSON(t, ts, "GET", "/api/item/FIND001-BARE", nil, true)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("old bare GET lookup route: expected 404, got %d", resp.StatusCode)
	}
	var notFound map[string]interface{}
	decodeJSON(t, resp, &notFound)
	if notFound["error"] != "not found" {
		t.Fatalf("old bare GET lookup route: expected catch-all error body, got %v", notFound)
	}

	// Same for the old bare path addressed with a numeric id.
	resp = doJSON(t, ts, "GET", fmt.Sprintf("/api/item/%d", item.ID), nil, true)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("old bare GET numeric route: expected 404, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	// Old bare DELETE route must not delete the item by barcode either.
	resp = doJSON(t, ts, "DELETE", "/api/item/FIND001-BARE", nil, true)
	if resp.StatusCode == http.StatusOK {
		t.Fatalf("old bare DELETE barcode route still succeeded (status %d)", resp.StatusCode)
	}
	resp.Body.Close()

	// The item still exists with its stock intact on the new route.
	resp = doJSON(t, ts, "GET", "/api/item/barcode/FIND001-BARE", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("new barcode route after rejected old DELETE: expected 200, got %d", resp.StatusCode)
	}
	var after struct {
		Found bool `json:"found"`
		Item  Item `json:"item"`
	}
	decodeJSON(t, resp, &after)
	if !after.Found || len(after.Item.Shelves) != 1 || after.Item.Shelves[0].Count != 1 {
		t.Fatalf("item changed after old bare DELETE: found=%v shelves=%+v", after.Found, after.Item.Shelves)
	}
}

// TestFind001NonNumericBarcodeLookupAndDeleteWork pins the normal flow on the
// new static prefix: lookup and delete-by-barcode still work end to end.
func TestFind001NonNumericBarcodeLookupAndDeleteWork(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	resp := doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": "Find001 Delete Me", "barcode": "FIND001-DEL", "quantity": 2, "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create fixture: expected 201, got %d", resp.StatusCode)
	}
	var item Item
	decodeJSON(t, resp, &item)

	resp = doJSON(t, ts, "GET", "/api/item/barcode/FIND001-DEL", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("lookup normal barcode: expected 200, got %d", resp.StatusCode)
	}
	var lookup struct {
		Found bool `json:"found"`
		Item  Item `json:"item"`
	}
	decodeJSON(t, resp, &lookup)
	if !lookup.Found || lookup.Item.ID != item.ID {
		t.Fatalf("normal barcode lookup = {found:%v id:%d}, want found item %d", lookup.Found, lookup.Item.ID, item.ID)
	}

	resp = doJSON(t, ts, "DELETE", "/api/item/barcode/FIND001-DEL", nil, true)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete normal barcode: expected 200, got %d", resp.StatusCode)
	}
	var del map[string]bool
	decodeJSON(t, resp, &del)
	if !del["deleted"] {
		t.Fatalf("delete normal barcode: expected deleted true, got %v", del)
	}

	// Shelf links zeroed/deleted by delete-by-barcode.
	var rows int64
	if err := OpenDB().Model(&ItemShelf{}).Where("item_id = ?", item.ID).Count(&rows).Error; err != nil {
		t.Fatalf("count shelf rows: %v", err)
	}
	if rows != 0 {
		t.Fatalf("expected 0 shelf rows after delete-by-barcode, got %d", rows)
	}
}
