package main

import (
	"encoding/csv"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

// ── FIND-004: csvSafe Unicode prefix bypass ────────────────────────────

func TestCsvSafeUnicodePrefixes(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		// Formula triggers with Unicode format/space prefixes must be quoted.
		{"plain =", "=1+1", "'=1+1"},
		{"BOM prefix", "\uFEFF=1+1", "'\uFEFF=1+1"},
		{"zero-width space prefix", "\u200B=1+1", "'\u200B=1+1"},
		{"LRM prefix", "\u200E=1+1", "'\u200E=1+1"},
		{"ZWNJ prefix", "\u200C=1+1", "'\u200C=1+1"},
		{"word joiner prefix", "\u2060=1+1", "'\u2060=1+1"},
		{"NBSP prefix", "\u00A0=1+1", "'\u00A0=1+1"},
		{"mixed prefix", "\u200B \t=1+1", "'\u200B \t=1+1"},
		{"control prefix", "\u0000=1+1", "'\u0000=1+1"},
		// Old behaviour preserved.
		{"leading space", " =cmd", "' =cmd"},
		{"leading tab plus", "\t+SUM(A1)", "'\t+SUM(A1)"},
		{"at sign", "@import", "'@import"},
		{"minus", "-1.5", "'-1.5"},
		// Non-triggers stay unchanged.
		{"trigger later", "a=1+1", "a=1+1"},
		{"empty", "", ""},
		{"plain text", "abc", "abc"},
		{"numeric", "1+1", "1+1"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := csvSafe(tc.in); got != tc.want {
				t.Fatalf("csvSafe(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

// TestExportQuotesFormulaAfterBOM is the end-to-end check: a BOM-prefixed
// formula name is accepted (BOM is Cf, not a control rune) and exported
// with the leading neutralization quote.
func TestExportQuotesFormulaAfterBOM(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	name := "\uFEFF=1+1"
	resp := doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": name, "quantity": 1, "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201, got %d", resp.StatusCode)
	}
	resp.Body.Close()

	req, _ := http.NewRequest("GET", ts.URL+"/api/export", nil)
	req.AddCookie(authCookie())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("export request failed: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read export body: %v", err)
	}

	rows, err := csv.NewReader(strings.NewReader(string(body))).ReadAll()
	if err != nil {
		t.Fatalf("parse export CSV: %v\nbody=%q", err, string(body))
	}
	want := "'" + name
	for _, row := range rows {
		if len(row) >= 2 && row[1] == want {
			return
		}
	}
	t.Fatalf("export missing quoted cell %q; body=%q", want, string(body))
}

// ── FIND-006: reject control runes in names and barcodes ───────────────

func TestValidNameAndBarcodeRejectControlRunes(t *testing.T) {
	nameCases := []struct {
		in string
		ok bool
	}{
		{"CTRL\x00NUL", false},
		{"CTRL\x01SOH", false},
		{"a\nb", false},
		{"a\tb", false},
		{"a\x7fb", false},   // DEL
		{"a\u0085b", false}, // C1
		{"Normal name", true},
		{"\uFEFF=1+1", true}, // BOM is Cf, not control
	}
	for _, tc := range nameCases {
		if _, ok := validName(tc.in); ok != tc.ok {
			t.Errorf("validName(%q) ok = %v, want %v", tc.in, ok, tc.ok)
		}
	}

	barcodeCases := []struct {
		in string
		ok bool
	}{
		{"BAR\x00NUL", false},
		{"BAR\x01SOH", false},
		{"a\nb", false},
		{"a\x7fb", false},
		{"12345", true},
	}
	for _, tc := range barcodeCases {
		if _, ok := validBarcode(tc.in); ok != tc.ok {
			t.Errorf("validBarcode(%q) ok = %v, want %v", tc.in, ok, tc.ok)
		}
	}
}

func TestHandlersRejectControlRunes(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	// POST create: NUL and SOH in name -> 400.
	for _, name := range []string{"CTRL\x00NUL", "CTRL\x01SOH"} {
		resp := doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
			"name": name, "quantity": 1, "shelfId": 1,
		}, true)
		resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Errorf("create name %q: expected 400, got %d", name, resp.StatusCode)
		}
	}

	// POST create: NUL in barcode -> 400.
	resp := doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": "BarcodeNul", "barcode": "BAR\x00NUL", "quantity": 1, "shelfId": 1,
	}, true)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("create barcode with NUL: expected 400, got %d", resp.StatusCode)
	}

	// Create a valid item, then PATCH its name with NUL -> 400.
	resp = doJSON(t, ts, "POST", "/api/item/create", map[string]interface{}{
		"name": "Patch target", "quantity": 1, "shelfId": 1,
	}, true)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create fixture: expected 201, got %d", resp.StatusCode)
	}
	var item Item
	decodeJSON(t, resp, &item)
	resp = doJSON(t, ts, "PATCH", fmt.Sprintf("/api/item/%d", item.ID), map[string]interface{}{
		"name": "CTRL\x00NUL",
	}, true)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("PATCH name with NUL: expected 400, got %d", resp.StatusCode)
	}

	// validName is shared by shelves and lists.
	resp = doJSON(t, ts, "POST", "/api/shelves", map[string]interface{}{
		"name": "Shelf\x00NUL", "listId": 1,
	}, true)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("create shelf name with NUL: expected 400, got %d", resp.StatusCode)
	}

	resp = doJSON(t, ts, "POST", "/api/lists", map[string]interface{}{
		"name": "List\x01SOH",
	}, true)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("create list name with SOH: expected 400, got %d", resp.StatusCode)
	}
}
