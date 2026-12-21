package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// ── Auth: decode before progressive-delay sleep ────────────────────────

// TestAuthDecodeBeforeDelayWithReadTimeout proves the request body is
// decoded BEFORE authShouldDelay sleeps. With a ReadTimeout shorter than
// the 2s delay tier and a body larger than net/http's 4 KB header buffer,
// decoding after the sleep hits the expired read deadline and returns 400
// "invalid JSON". Decoding first must still admit the request (401 after
// the delay, since the credentials are wrong).
func TestAuthDecodeBeforeDelayWithReadTimeout(t *testing.T) {
	clearRateLimiters()
	clearAuthRateLimiters()
	t.Cleanup(clearAuthRateLimiters)

	db := OpenDB()
	mux := http.NewServeMux()
	setupRoutes(mux, db)

	ts := httptest.NewUnstartedServer(mux)
	// Shorter than the 2s delay triggered below; longer than an immediate
	// local body read so a correct decode easily finishes in time.
	ts.Config.ReadTimeout = 1 * time.Second
	ts.Start()
	defer ts.Close()

	// 5 failures puts this IP on the 2s delay tier.
	for i := 0; i < authMaxFailures; i++ {
		authRecordFailure("127.0.0.1")
	}

	// Body > 4 KB so the decode must actually read from the connection
	// rather than being served entirely from the buffered header bytes.
	email := strings.Repeat("a", 5000) + "@example.com"
	payload, err := json.Marshal(map[string]string{
		"email":    email,
		"password": "wrong-password",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(payload) <= 4096 {
		t.Fatalf("test payload must exceed the 4KB buffer, got %d bytes", len(payload))
	}

	start := time.Now()
	resp, err := http.Post(ts.URL+"/api/auth", "application/json", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("auth request failed: %v", err)
	}
	defer resp.Body.Close()
	elapsed := time.Since(start)

	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 (body decoded before delay, then wrong creds); got %d — 400 means the body was decoded after the sleep hit the expired read deadline", resp.StatusCode)
	}
	if elapsed < 2*time.Second {
		t.Fatalf("expected the 2s progressive delay to still apply, elapsed %v", elapsed)
	}
}

// ── Auth: concurrent bcrypt bounded by authDelaySem ────────────────────

// TestAuthBcryptSlotExhaustionReturns429 fills all authDelaySem slots and
// sends a fresh-IP login. authShouldDelay passes (no recorded failures),
// so the request reaches the bcrypt claim; with no slot free it must fail
// fast with 429 instead of running an unbounded bcrypt comparison.
func TestAuthBcryptSlotExhaustionReturns429(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()
	t.Cleanup(clearAuthRateLimiters)

	drain := func() {
		for i := 0; i < authDelaySlots; i++ {
			<-authDelaySem
		}
	}
	for i := 0; i < authDelaySlots; i++ {
		select {
		case authDelaySem <- struct{}{}:
		default:
			t.Fatalf("authDelaySem already had a token before fill (leaked from another test)")
		}
	}
	drained := false
	defer func() {
		if !drained {
			drain()
		}
	}()

	body, _ := json.Marshal(map[string]string{
		"email":    "nobody@example.com",
		"password": "anything",
	})
	resp, err := http.Post(ts.URL+"/api/auth", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("auth request failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 when all bcrypt slots are held, got %d", resp.StatusCode)
	}

	// Releasing the slots must let the same request through to the normal
	// 401 path — proves the 429 was slot exhaustion, not a general failure.
	drain()
	drained = true
	resp2, err := http.Post(ts.URL+"/api/auth", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("auth request after release failed: %v", err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 once bcrypt slots are free, got %d", resp2.StatusCode)
	}
}

// ── Login CSRF: POST /api/auth requires JSON Content-Type ──────────────

func TestAuthLoginRequiresJSONContentType(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	body, _ := json.Marshal(map[string]string{
		"email":    "test@test.com",
		"password": "test-password",
	})

	// Cross-site simple form: text/plain with a valid JSON body must be
	// rejected before authHandler runs and must not set a session cookie.
	req, _ := http.NewRequest("POST", ts.URL+"/api/auth", bytes.NewReader(body))
	req.Header.Set("Content-Type", "text/plain")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("text/plain login failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for text/plain login, got %d", resp.StatusCode)
	}
	for _, c := range resp.Cookies() {
		if c.Name == getCookieName() && c.Value != "" {
			t.Fatal("text/plain login must not set a session cookie")
		}
	}

	// Missing Content-Type (bodyless/simple cross-site fetch) also rejected.
	req2, _ := http.NewRequest("POST", ts.URL+"/api/auth", bytes.NewReader(body))
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("missing content-type login failed: %v", err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing Content-Type login, got %d", resp2.StatusCode)
	}

	// Proper JSON login still works.
	resp3, err := http.Post(ts.URL+"/api/auth", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("application/json login failed: %v", err)
	}
	resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for application/json login, got %d", resp3.StatusCode)
	}
}

// ── Tarpit: trailing-slash probe match ─────────────────────────────────

func TestScannerProbeTrailingSlashMatch(t *testing.T) {
	cases := []struct {
		path string
		want bool
	}{
		{"/.env", true},
		{"/.env/", true},
		{"/.env.backup/", true},
		{"/.git/config/", true},
		{"/config.json/", true},
		{"/wp-admin/", true},
		{"/wp-admin", true},
		{"/admin/", true},
		{"/", false},
		{"/api/health", false},
		{"/not-a-probe/", false},
		{"/.env//", false}, // only one trailing slash is stripped
	}
	for _, c := range cases {
		if got := isScannerProbe(c.path); got != c.want {
			t.Errorf("isScannerProbe(%q) = %v, want %v", c.path, got, c.want)
		}
	}
}

// TestTarpitTrailingSlashRouteIntegration exercises the full route when
// the frontend dist is present (setupRoutes only registers the catch-all
// then); otherwise skipped like the existing tarpit integration tests.
func TestTarpitTrailingSlashRouteIntegration(t *testing.T) {
	if _, err := os.Stat("../frontend/dist"); err != nil {
		t.Skip("frontend dist not built — tarpit routes unregistered")
	}
	ts := newTestServer(t)
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/.env/")
	if err != nil {
		t.Fatalf("tarpit request failed: %v", err)
	}
	defer resp.Body.Close()
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("expected trailing-slash probe to enter the tarpit (application/json), got Content-Type %q", ct)
	}
}

// ── Tarpit: bounded per-write deadlines ────────────────────────────────

// tarpitStreamWriter is a ResponseWriter + Flusher + SetWriteDeadline
// recorder. Every Write/Flush records whether a live bounded deadline was
// armed, and the writer cancels the request context after stopAfter writes
// so serveTarpit exits promptly.
type tarpitStreamWriter struct {
	header http.Header

	mu          sync.Mutex
	deadlines   []time.Time
	setTimes    []time.Time
	current     time.Time
	writes      int
	flushes     int
	badDeadline bool
	stopAfter   int
	cancel      context.CancelFunc
}

func newTarpitStreamWriter(cancel context.CancelFunc, stopAfter int) *tarpitStreamWriter {
	return &tarpitStreamWriter{
		header:    make(http.Header),
		cancel:    cancel,
		stopAfter: stopAfter,
	}
}

func (w *tarpitStreamWriter) Header() http.Header { return w.header }
func (w *tarpitStreamWriter) WriteHeader(int)     {}

func (w *tarpitStreamWriter) noteWriteLocked() {
	now := time.Now()
	if w.current.IsZero() || !w.current.After(now) || w.current.Sub(now) > tarpitWriteTimeout+time.Second {
		w.badDeadline = true
	}
}

func (w *tarpitStreamWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.noteWriteLocked()
	w.writes++
	if w.cancel != nil && w.writes >= w.stopAfter {
		w.cancel()
	}
	return len(p), nil
}

func (w *tarpitStreamWriter) Flush() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.noteWriteLocked()
	w.flushes++
}

func (w *tarpitStreamWriter) SetWriteDeadline(t time.Time) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.deadlines = append(w.deadlines, t)
	w.setTimes = append(w.setTimes, time.Now())
	w.current = t
	return nil
}

func TestTarpitFlusherLoopPerWriteDeadline(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	w := newTarpitStreamWriter(cancel, 2)
	req := httptest.NewRequest(http.MethodGet, "/.env/", nil).WithContext(ctx)

	done := make(chan struct{})
	go func() {
		serveTarpit(w, req)
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		cancel()
		t.Fatal("serveTarpit did not exit after context cancellation (deadline test hung)")
	}

	w.mu.Lock()
	defer w.mu.Unlock()

	if w.writes < 2 {
		t.Fatalf("expected at least 2 streamed writes, got %d", w.writes)
	}
	if w.flushes < 2 {
		t.Fatalf("expected a Flush per streamed write, got %d", w.flushes)
	}
	if len(w.deadlines) < w.writes {
		t.Fatalf("expected a write deadline per iteration (>= %d), got %d", w.writes, len(w.deadlines))
	}
	if w.badDeadline {
		t.Fatal("a Write/Flush ran without a live bounded write deadline (zero or stale deadline)")
	}
	for i, d := range w.deadlines {
		if d.IsZero() {
			t.Fatalf("deadline %d is zero — unbounded write deadline (regression)", i)
		}
		delta := d.Sub(w.setTimes[i])
		if delta < tarpitWriteTimeout-500*time.Millisecond || delta > tarpitWriteTimeout+500*time.Millisecond {
			t.Fatalf("deadline %d is %v from set time, want ~%v", i, delta, tarpitWriteTimeout)
		}
	}
}

// tarpitNoFlushWriter deliberately does NOT implement http.Flusher, to
// exercise serveTarpit's fallback loop. Write fails immediately so the
// handler must bail after one bounded-deadline write.
type tarpitNoFlushWriter struct {
	header      http.Header
	deadlines   []time.Time
	setTimes    []time.Time
	current     time.Time
	writes      int
	badDeadline bool
}

func (w *tarpitNoFlushWriter) Header() http.Header { return w.header }
func (w *tarpitNoFlushWriter) WriteHeader(int)     {}

func (w *tarpitNoFlushWriter) Write([]byte) (int, error) {
	now := time.Now()
	if w.current.IsZero() || !w.current.After(now) || w.current.Sub(now) > tarpitWriteTimeout+time.Second {
		w.badDeadline = true
	}
	w.writes++
	return 0, errors.New("simulated stalled reader")
}

func (w *tarpitNoFlushWriter) SetWriteDeadline(t time.Time) error {
	w.deadlines = append(w.deadlines, t)
	w.setTimes = append(w.setTimes, time.Now())
	w.current = t
	return nil
}

func TestTarpitFallbackLoopPerWriteDeadline(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	w := &tarpitNoFlushWriter{header: make(http.Header)}
	req := httptest.NewRequest(http.MethodGet, "/.env", nil).WithContext(ctx)
	serveTarpit(w, req)

	if w.writes != 1 {
		t.Fatalf("expected the fallback loop to bail after the first failed write, got %d writes", w.writes)
	}
	if len(w.deadlines) < 1 {
		t.Fatal("expected a write deadline before the fallback write")
	}
	if w.badDeadline {
		t.Fatal("fallback Write ran without a live bounded write deadline (zero or stale deadline)")
	}
	for i, d := range w.deadlines {
		if d.IsZero() {
			t.Fatalf("fallback deadline %d is zero — unbounded write deadline (regression)", i)
		}
		delta := d.Sub(w.setTimes[i])
		if delta < tarpitWriteTimeout-500*time.Millisecond || delta > tarpitWriteTimeout+500*time.Millisecond {
			t.Fatalf("fallback deadline %d is %v from set time, want ~%v", i, delta, tarpitWriteTimeout)
		}
	}
}
