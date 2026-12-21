package main

import (
	"bytes"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

// ── Validation (F15: rune counts, not bytes) ───────────────────────────

// TestValidNameCountsRunes pins the char/byte distinction: error messages
// promise "≤ 100 chars", so a 60-rune multibyte name (120 bytes) must be
// accepted, while 101 runes must be rejected regardless of byte length.
func TestValidNameCountsRunes(t *testing.T) {
	multibyte := strings.Repeat("é", 60) // 60 runes, 120 bytes
	if utf8.RuneCountInString(multibyte) != 60 || len(multibyte) <= maxNameLength {
		t.Fatalf("fixture invalid: %d runes, %d bytes", utf8.RuneCountInString(multibyte), len(multibyte))
	}

	cases := []struct {
		name   string
		input  string
		want   string
		wantOK bool
	}{
		{"empty rejected", "", "", false},
		{"whitespace only rejected", "   ", "", false},
		{"100 ASCII chars accepted", strings.Repeat("a", 100), strings.Repeat("a", 100), true},
		{"101 ASCII chars rejected", strings.Repeat("a", 101), "", false},
		{"multibyte within 100 runes accepted (120 bytes)", multibyte, multibyte, true},
		{"100 CJK runes accepted (300 bytes)", strings.Repeat("冷", 100), strings.Repeat("冷", 100), true},
		{"101 CJK runes rejected", strings.Repeat("冷", 101), "", false},
		{"trimming happens before counting", "  " + strings.Repeat("a", 100) + "  ", strings.Repeat("a", 100), true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := validName(tc.input)
			if ok != tc.wantOK {
				t.Fatalf("validName(%d runes / %d bytes) ok = %v, want %v", utf8.RuneCountInString(tc.input), len(tc.input), ok, tc.wantOK)
			}
			if ok && got != tc.want {
				t.Fatalf("validName returned %q, want %q", got, tc.want)
			}
		})
	}
}

// TestValidBarcodeCountsRunes mirrors the name test for the 255-char limit.
func TestValidBarcodeCountsRunes(t *testing.T) {
	multibyte := strings.Repeat("é", 200) // 200 runes, 400 bytes
	if utf8.RuneCountInString(multibyte) != 200 || len(multibyte) <= 255 {
		t.Fatalf("fixture invalid: %d runes, %d bytes", utf8.RuneCountInString(multibyte), len(multibyte))
	}

	cases := []struct {
		name   string
		input  string
		want   string
		wantOK bool
	}{
		{"empty rejected", "", "", false},
		{"whitespace only rejected", " \t ", "", false},
		{"255 ASCII chars accepted", strings.Repeat("b", 255), strings.Repeat("b", 255), true},
		{"256 ASCII chars rejected", strings.Repeat("b", 256), "", false},
		{"multibyte within 255 runes accepted (400 bytes)", multibyte, multibyte, true},
		{"255 multibyte runes accepted (510 bytes)", strings.Repeat("é", 255), strings.Repeat("é", 255), true},
		{"256 multibyte runes rejected", strings.Repeat("é", 256), "", false},
		{"trimming happens before counting", "  abc123  ", "abc123", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := validBarcode(tc.input)
			if ok != tc.wantOK {
				t.Fatalf("validBarcode(%d runes / %d bytes) ok = %v, want %v", utf8.RuneCountInString(tc.input), len(tc.input), ok, tc.wantOK)
			}
			if ok && got != tc.want {
				t.Fatalf("validBarcode returned %q, want %q", got, tc.want)
			}
		})
	}
}

// ── Logging: sanitization, truncation, file modes (F12, r2 lows) ───────

func hasControlByte(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

func TestSanitizeLogEscapesControlChars(t *testing.T) {
	cases := []struct {
		name  string
		input string
		want  string
	}{
		{"plain path unchanged", "/api/items/123", "/api/items/123"},
		{"newline escaped", "/api/items\n[2026-01-01] [ERROR] forged", `/api/items\x0A[2026-01-01] [ERROR] forged`},
		{"carriage return escaped", "a\rb", `a\x0Db`},
		{"escape byte escaped", "\x1b[31mred\x1b[0m", `\x1B[31mred\x1B[0m`},
		{"NUL escaped", "a\x00b", `a\x00b`},
		{"DEL escaped", "a\x7fb", `a\x7Fb`},
		{"valid UTF-8 preserved", "/日本語/é", "/日本語/é"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := sanitizeLog(tc.input)
			if got != tc.want {
				t.Fatalf("sanitizeLog(%q) = %q, want %q", tc.input, got, tc.want)
			}
			if hasControlByte(got) {
				t.Fatalf("sanitizeLog(%q) still contains a control byte: %q", tc.input, got)
			}
		})
	}
}

// TestRequestLoggingSanitizesPathAndUserAgent drives the middleware with a
// decoded path containing CR/LF/ESC and a User-Agent with a newline/ANSI
// escape, then asserts the captured log output has exactly two lines (one
// debug, one completion) and no raw control bytes.
func TestRequestLoggingSanitizesPathAndUserAgent(t *testing.T) {
	logger := GetLogger()
	var buf bytes.Buffer
	logger.mu.Lock()
	oldStd := logger.stdLogger
	oldFile := logger.fileLogger
	oldLevel := logger.level
	logger.stdLogger = log.New(&buf, "", 0)
	logger.fileLogger = nil // keep captured output isolated from the shared file
	logger.level = levelDebug
	logger.mu.Unlock()
	t.Cleanup(func() {
		logger.mu.Lock()
		logger.stdLogger = oldStd
		logger.fileLogger = oldFile
		logger.level = oldLevel
		logger.mu.Unlock()
	})

	h := requestLoggingMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	req := httptest.NewRequest(http.MethodGet, "/api/items", nil)
	// net/http percent-decodes URL.Path, so %0A/%0D/%1B arrive as raw bytes.
	req.URL.Path = "/api/items\n\r[2026-01-01T00:00:00.000] [ERROR] forged\x1b[31m"
	req.Header.Set("User-Agent", "evil\n[ERROR] forged\x1b[31m")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	out := buf.String()
	lines := strings.Split(strings.TrimRight(out, "\n"), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected 2 log lines (debug + completion), got %d:\n%s", len(lines), out)
	}
	if strings.ContainsAny(out, "\r\x1b") {
		t.Fatalf("log output contains raw CR/ESC: %q", out)
	}
	for _, line := range lines {
		if hasControlByte(line) {
			t.Fatalf("log line contains raw control byte: %q", line)
		}
	}
	if !strings.Contains(out, `\x0A`) || !strings.Contains(out, `\x0D`) || !strings.Contains(out, `\x1B`) {
		t.Fatalf("log output missing escaped control markers: %q", out)
	}
}

func TestTruncateRuneSafe(t *testing.T) {
	if got := truncate("hello world", 8); got != "hello..." {
		t.Fatalf("truncate ASCII = %q, want %q", got, "hello...")
	}
	if got := truncate("short", 80); got != "short" {
		t.Fatalf("truncate short = %q, want unchanged", got)
	}
	if got := truncate("abc", 3); got != "abc" {
		t.Fatalf("truncate exact fit = %q, want unchanged", got)
	}
	if got := truncate("abcdef", 2); got != "ab" {
		t.Fatalf("truncate maxLen<3 = %q, want %q", got, "ab")
	}
	if got := truncate("abcdef", 0); got != "" {
		t.Fatalf("truncate maxLen=0 = %q, want empty", got)
	}

	// 2-byte runes: a byte slice at 7 would split the 4th é.
	multibyte := strings.Repeat("é", 100)
	got := truncate(multibyte, 10)
	if !utf8.ValidString(got) {
		t.Fatalf("truncate produced invalid UTF-8: %q", got)
	}
	if n := utf8.RuneCountInString(got); n != 10 {
		t.Fatalf("truncate rune count = %d, want 10 (%q)", n, got)
	}
	if !strings.HasSuffix(got, "...") {
		t.Fatalf("truncate = %q, want ellipsis suffix", got)
	}

	// 4-byte runes (emoji) must also never be split.
	got = truncate(strings.Repeat("😀", 50), 10)
	if !utf8.ValidString(got) || utf8.RuneCountInString(got) != 10 {
		t.Fatalf("truncate emoji = %q (valid=%v, runes=%d), want 10 valid runes",
			got, utf8.ValidString(got), utf8.RuneCountInString(got))
	}
}

func TestOpenLogFileModeAndPermissions(t *testing.T) {
	path := filepath.Join(t.TempDir(), "server.log")
	f, err := openLogFile(path)
	if err != nil {
		t.Fatalf("openLogFile: %v", err)
	}
	f.Close()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat new log file: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0600 {
		t.Fatalf("new log file mode = %04o, want 0600", perm)
	}

	// Files created by older versions with 0644 are tightened on open.
	legacy := filepath.Join(t.TempDir(), "legacy.log")
	if err := os.WriteFile(legacy, []byte("old\n"), 0644); err != nil {
		t.Fatalf("write legacy log: %v", err)
	}
	if err := os.Chmod(legacy, 0644); err != nil {
		t.Fatalf("chmod legacy log: %v", err)
	}
	f, err = openLogFile(legacy)
	if err != nil {
		t.Fatalf("openLogFile(legacy): %v", err)
	}
	f.Close()
	info, err = os.Stat(legacy)
	if err != nil {
		t.Fatalf("stat legacy log: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0600 {
		t.Fatalf("pre-existing 0644 log mode after open = %04o, want 0600", perm)
	}
}

func TestOpenLogFileRefusesSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target.txt")
	if err := os.WriteFile(target, []byte("original"), 0644); err != nil {
		t.Fatalf("write target: %v", err)
	}
	link := filepath.Join(dir, "server.log")
	if err := os.Symlink(target, link); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	if f, err := openLogFile(link); err == nil {
		f.Close()
		t.Fatal("openLogFile followed a symlink; want error (O_NOFOLLOW)")
	}
	data, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("read symlink target: %v", err)
	}
	if string(data) != "original" {
		t.Fatalf("symlink target was modified: %q", data)
	}
}

// TestRotateStepAfterCloseDoesNotReopen pins the Close/rotate race fix:
// a rotation tick that runs after Close must not reopen logPath.
func TestRotateStepAfterCloseDoesNotReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "server.log")
	f, err := openLogFile(path)
	if err != nil {
		t.Fatalf("openLogFile: %v", err)
	}
	l := &AppLogger{
		level:      levelInfo,
		stdLogger:  log.New(io.Discard, "", 0),
		file:       f,
		fileLogger: log.New(f, "", 0),
		logPath:    path,
		done:       make(chan struct{}),
	}
	l.Close()

	if l.rotateStep() {
		t.Fatal("rotateStep returned true after Close, want false")
	}
	l.mu.Lock()
	file, fileLogger := l.file, l.fileLogger
	l.mu.Unlock()
	if file != nil || fileLogger != nil {
		t.Fatal("rotateStep reopened the log file after Close")
	}
	l.Close() // must remain idempotent
}

// TestRotateStepRetriesFailedOpenBeforeClose ensures the reopen-retry
// behavior is preserved when the logger is still open.
func TestRotateStepRetriesFailedOpenBeforeClose(t *testing.T) {
	path := filepath.Join(t.TempDir(), "server.log")
	l := &AppLogger{
		level:     levelInfo,
		stdLogger: log.New(io.Discard, "", 0),
		logPath:   path,
		done:      make(chan struct{}),
	}
	if !l.rotateStep() {
		t.Fatal("rotateStep returned false before Close")
	}
	l.mu.Lock()
	file := l.file
	l.mu.Unlock()
	if file == nil {
		t.Fatal("rotateStep did not reopen a missing log file before Close")
	}
	l.Close()
}

// TestRotateStepRotatesOversizedFile pins rotation behavior and that the
// reopened file after rotation is created 0600 via openLogFile.
func TestRotateStepRotatesOversizedFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "server.log")
	f, err := openLogFile(path)
	if err != nil {
		t.Fatalf("openLogFile: %v", err)
	}
	if err := f.Truncate(maxLogSize + 1); err != nil {
		f.Close()
		t.Fatalf("truncate log fixture: %v", err)
	}
	l := &AppLogger{
		level:      levelInfo,
		stdLogger:  log.New(io.Discard, "", 0),
		file:       f,
		fileLogger: log.New(f, "", 0),
		logPath:    path,
		done:       make(chan struct{}),
	}
	if !l.rotateStep() {
		t.Fatal("rotateStep returned false before Close")
	}
	l.mu.Lock()
	reopened := l.file
	l.mu.Unlock()
	if reopened == nil {
		t.Fatal("rotateStep did not reopen after rotation")
	}
	l.Close()

	if _, err := os.Stat(path + ".1"); err != nil {
		t.Fatalf("rotated backup %s.1 missing: %v", path, err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat new log after rotation: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0600 {
		t.Fatalf("reopened log mode = %04o, want 0600", perm)
	}
}
