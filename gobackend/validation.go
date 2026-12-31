package main

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	maxNameLength   = 100
	maxQuantity     = 9999
	maxSearchLength = 200

	// msgCountRange is the single user-facing message for any count
	// outside 0–9999 (direct PATCH and every increment path that would
	// push a stored count past the ceiling).
	msgCountRange = "count must be 0–9999"
)

// hasControlRune reports whether s contains a Unicode control rune
// (C0, DEL, or C1 — including NUL, newline, and tab). Control characters
// make stored values unsafe for CSV export and other consumers.
func hasControlRune(s string) bool {
	for _, r := range s {
		if unicode.IsControl(r) {
			return true
		}
	}
	return false
}

// validName returns the trimmed name and true if non-empty, ≤ maxNameLength,
// and free of control characters. Length is counted in runes, not bytes:
// handler errors promise "≤ 100 chars", and len() rejected a 60-rune
// CJK/emoji name (120–240 bytes) while accepting 100 ASCII bytes — same
// limit, different meaning per script.
func validName(name string) (string, bool) {
	n := strings.TrimSpace(name)
	return n, n != "" && utf8.RuneCountInString(n) <= maxNameLength && !hasControlRune(n)
}

// validQty returns true if n is 1–9999 (for create/scan).
func validQty(n int) bool {
	return n >= 1 && n <= maxQuantity
}

// validCount returns true if n is 0–9999 (for PATCH).
func validCount(n int) bool {
	return n >= 0 && n <= maxQuantity
}

// validMode returns true if m is "increment" or "decrement".
func validMode(m string) bool {
	return m == "increment" || m == "decrement"
}

// validBarcode returns the trimmed barcode and true if non-empty, ≤ 255,
// and free of control characters. Runes, not bytes, for the same reason
// as validName (error text says chars).
func validBarcode(b string) (string, bool) {
	bc := strings.TrimSpace(b)
	return bc, bc != "" && utf8.RuneCountInString(bc) <= 255 && !hasControlRune(bc)
}
