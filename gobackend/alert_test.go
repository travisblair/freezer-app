package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// smtpEvent is one client-to-server command observed by the test server.
type smtpEvent string

const (
	evSTARTTLS      smtpEvent = "starttls"
	evAuthBeforeTLS smtpEvent = "auth-before-tls"
	evAuthAfterTLS  smtpEvent = "auth-after-tls"
	evMailAfterTLS  smtpEvent = "mail-after-tls"
)

// startTestSMTPServer runs a minimal SMTP server that advertises STARTTLS
// (the Gmail-587 shape) and records the command sequence on `events`.
// TLS is enabled if advertiseSTARTTLS is true; the server does not require
// certificate trust — the client's verify result is irrelevant to the
// contract under test (STARTTLS must precede AUTH).
func startTestSMTPServer(t *testing.T, advertiseSTARTTLS bool) (addr string, events chan smtpEvent, closeFn func()) {
	t.Helper()

	cert, err := selfSignedCert(t)
	if err != nil {
		t.Fatalf("self-signed cert: %v", err)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	events = make(chan smtpEvent, 16)

	done := make(chan struct{})
	go func() {
		defer close(done)
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()

		r := bufio.NewReader(conn)
		w := bufio.NewWriter(conn)
		write := func(format string, args ...any) bool {
			_, err := fmt.Fprintf(w, format, args...)
			if err != nil {
				return false
			}
			return w.Flush() == nil
		}
		if !write("220 test ESMTP\r\n") {
			return
		}
		tlsActive := false
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				return // client went away (normal after a verify failure)
			}
			line = strings.TrimSpace(line)
			upper := strings.ToUpper(line)
			switch {
			case strings.HasPrefix(upper, "EHLO"):
				if advertiseSTARTTLS {
					if !write("250-test\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n") {
						return
					}
				} else {
					if !write("250-test\r\n250 AUTH PLAIN\r\n") {
						return
					}
				}
			case upper == "STARTTLS":
				events <- evSTARTTLS
				if !write("220 Ready to start TLS\r\n") {
					return
				}
				tconn := tls.Server(conn, &tls.Config{Certificates: []tls.Certificate{cert}})
				// The client may abort the handshake over our untrusted
				// cert; the STARTTLS command is what this test pins, so
				// continue serving either way.
				if err := tconn.Handshake(); err != nil {
					// Still record that TLS was negotiated up to the
					// client's abort — future commands, if any, are TLS.
					r = bufio.NewReader(tconn)
					w = bufio.NewWriter(tconn)
					tlsActive = true
				} else {
					r = bufio.NewReader(tconn)
					w = bufio.NewWriter(tconn)
					tlsActive = true
				}
			case strings.HasPrefix(upper, "AUTH"):
				if !tlsActive {
					events <- evAuthBeforeTLS
					if !write("530 Must issue STARTTLS first\r\n") {
						return
					}
				} else {
					events <- evAuthAfterTLS
					if !write("235 2.7.0 Accepted\r\n") {
						return
					}
				}
			case strings.HasPrefix(upper, "MAIL"):
				if tlsActive {
					events <- evMailAfterTLS
				}
				if !write("250 OK\r\n") {
					return
				}
			case strings.HasPrefix(upper, "RCPT"):
				if !write("250 OK\r\n") {
					return
				}
			case upper == "DATA":
				if !write("354 End data with <CR><LF>.<CR><LF>\r\n") {
					return
				}
				for {
					l, err := r.ReadString('\n')
					if err != nil {
						return
					}
					if l == ".\r\n" || l == ".\n" {
						break
					}
				}
				if !write("250 OK: queued\r\n") {
					return
				}
			case upper == "QUIT":
				if !write("221 Bye\r\n") {
					return
				}
				return
			default:
				if !write("250 OK\r\n") {
					return
				}
			}
		}
	}()

	return ln.Addr().String(), events, func() {
		ln.Close()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	}
}

// selfSignedCert generates a throwaway cert for the TLS handshake. Its
// trust status is irrelevant: the test pins the SMTP command sequence.
func selfSignedCert(t *testing.T) (tls.Certificate, error) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return tls.Certificate{}, err
	}
	tmpl := x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "test.local"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(key)})
	return tls.X509KeyPair(certPEM, keyPEM)
}

// resetAlertConfigForTest re-reads ALERT_* env for one test. Caller must
// hold the package's config Once reset — do not use in parallel tests.
// Cleanup re-resets the Once after t.Setenv restores the environment so
// the cached test config cannot leak into later tests.
func resetAlertConfigForTest(t *testing.T) {
	t.Helper()
	alertCfgOnce = sync.Once{}
	alertCfg = nil
	t.Cleanup(func() {
		alertCfgOnce = sync.Once{}
		alertCfg = nil
	})
}

// drainEvents reads events until the deadline or the channel is empty.
func drainEvents(ch chan smtpEvent, wait time.Duration) []smtpEvent {
	var out []smtpEvent
	deadline := time.Now().Add(wait)
	for {
		select {
		case e := <-ch:
			out = append(out, e)
		case <-time.After(time.Until(deadline)):
			return out
		}
	}
}

// TestTrySendAlertUsesStartTLS pins the Aug-31 regression: the manual SMTP
// rewrite dropped STARTTLS, so smtp.PlainAuth refused credentials
// ("unencrypted connection") and every alert failed silently. Against a
// server that advertises STARTTLS, the client must issue STARTTLS before
// AUTH — with the regression it never sends either.
func TestTrySendAlertUsesStartTLS(t *testing.T) {
	addr, events, closeFn := startTestSMTPServer(t, true)
	defer closeFn()
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		t.Fatalf("split addr: %v", err)
	}

	t.Setenv("ALERT_SMTP_HOST", host)
	t.Setenv("ALERT_SMTP_PORT", port)
	t.Setenv("ALERT_EMAIL", "sender@test.local")
	t.Setenv("ALERT_APP_PASSWORD", "test-password")
	t.Setenv("ALERT_TO", "receiver@test.local")
	resetAlertConfigForTest(t)

	_ = trySendAlert("test subject", "test body") // error is the untrusted-cert result; irrelevant here

	got := drainEvents(events, 2*time.Second)
	hasSTARTTLS := false
	for _, e := range got {
		if e == evSTARTTLS {
			hasSTARTTLS = true
		}
		if e == evAuthBeforeTLS {
			t.Fatalf("client sent AUTH on plaintext: %v", got)
		}
	}
	if !hasSTARTTLS {
		t.Fatalf("client never issued STARTTLS (regression). events: %v", got)
	}
}

// ── r2 #3: SMTP greeting deadline ───────────────────────────────────────

// TestTrySendAlertGreetingDeadline pins r2 #3: smtp.NewClient reads the 220
// greeting synchronously, and the dial timeout only covers TCP connect. A
// peer that accepts the connection but never sends a banner must not hang
// trySendAlert forever — the deadline must be armed before NewClient.
func TestTrySendAlertGreetingDeadline(t *testing.T) {
	oldSession := alertSessionTimeout
	alertSessionTimeout = 150 * time.Millisecond
	t.Cleanup(func() { alertSessionTimeout = oldSession })

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	done := make(chan struct{})
	defer close(done)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		<-done // accept TCP but never send the SMTP banner
	}()

	host, port, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatalf("split addr: %v", err)
	}
	t.Setenv("ALERT_SMTP_HOST", host)
	t.Setenv("ALERT_SMTP_PORT", port)
	t.Setenv("ALERT_EMAIL", "sender@test.local")
	t.Setenv("ALERT_APP_PASSWORD", "test-password")
	t.Setenv("ALERT_TO", "receiver@test.local")
	resetAlertConfigForTest(t)

	errCh := make(chan error, 1)
	go func() { errCh <- trySendAlert("test subject", "test body") }()
	select {
	case err := <-errCh:
		if err == nil {
			t.Fatal("expected greeting read to fail with a deadline error, got nil")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("trySendAlert hung waiting for the SMTP greeting: deadline not armed before smtp.NewClient")
	}
}

// ── r2 #4: retry-path logging ───────────────────────────────────────────

// newBufferLogger builds an AppLogger that writes only to a buffer so tests
// can assert log lines without touching the /tmp/server.log singleton.
func newBufferLogger() (*AppLogger, *bytes.Buffer) {
	var buf bytes.Buffer
	return &AppLogger{stdLogger: log.New(&buf, "", 0), level: levelInfo}, &buf
}

// TestSendAlertRetryLogsEveryFailure pins r2 #4: every attempt failure is
// logged with its attempt number and error, and exhausting all attempts
// logs a final "alert send failed after N attempts" error (the old loop
// swallowed err silently).
func TestSendAlertRetryLogsEveryFailure(t *testing.T) {
	logger, buf := newBufferLogger()
	attempts := 0
	send := func(subject, body string) error {
		attempts++
		return fmt.Errorf("smtp unreachable #%d", attempts)
	}
	var slept []time.Duration
	sleep := func(d time.Duration) { slept = append(slept, d) }

	sendAlertRetryLoop("test subject", "test body", send, sleep, logger)

	if attempts != 5 {
		t.Fatalf("attempts = %d, want 5", attempts)
	}
	wantSlept := []time.Duration{30 * time.Second, 90 * time.Second, 180 * time.Second, 300 * time.Second}
	if !slices.Equal(slept, wantSlept) {
		t.Fatalf("backoff delays = %v, want %v", slept, wantSlept)
	}
	out := buf.String()
	for i := 1; i <= 5; i++ {
		if !strings.Contains(out, fmt.Sprintf("alert attempt %d/5 failed", i)) {
			t.Errorf("missing attempt %d failure log; output:\n%s", i, out)
		}
		if !strings.Contains(out, fmt.Sprintf("smtp unreachable #%d", i)) {
			t.Errorf("missing error for attempt %d; output:\n%s", i, out)
		}
	}
	if !strings.Contains(out, "alert send failed after 5 attempts") {
		t.Errorf("missing final failure log; output:\n%s", out)
	}
}

// TestSendAlertRetryStopsOnSuccess verifies the retry loop stops at the
// first successful attempt and does not log a final failure.
func TestSendAlertRetryStopsOnSuccess(t *testing.T) {
	logger, buf := newBufferLogger()
	attempts := 0
	send := func(subject, body string) error {
		attempts++
		if attempts < 3 {
			return errors.New("temporary failure")
		}
		return nil
	}
	sleepCalls := 0
	sleep := func(time.Duration) { sleepCalls++ }

	sendAlertRetryLoop("test subject", "test body", send, sleep, logger)

	if attempts != 3 {
		t.Fatalf("attempts = %d, want 3 (stop on first success)", attempts)
	}
	if sleepCalls != 2 {
		t.Fatalf("sleep calls = %d, want 2", sleepCalls)
	}
	out := buf.String()
	if strings.Contains(out, "alert send failed after") {
		t.Errorf("unexpected final failure log after success; output:\n%s", out)
	}
	if !strings.Contains(out, "alert attempt 2/5 failed") {
		t.Errorf("missing failure log for attempts before success; output:\n%s", out)
	}
}

// ── r2 #5: marker/sentinel directory and fail-closed removal ────────────

// setEnabledAlertEnv makes getAlertConfig().enabled() true without any
// SMTP traffic (the crash sender is stubbed in marker tests).
func setEnabledAlertEnv(t *testing.T) {
	t.Helper()
	t.Setenv("ALERT_SMTP_HOST", "127.0.0.1")
	t.Setenv("ALERT_SMTP_PORT", "1")
	t.Setenv("ALERT_EMAIL", "sender@test.local")
	t.Setenv("ALERT_APP_PASSWORD", "test-password")
	t.Setenv("ALERT_TO", "receiver@test.local")
	resetAlertConfigForTest(t)
}

// stubCrashAlert replaces the crash-alert sender for one test and returns a
// pointer to the recorded subjects.
func stubCrashAlert(t *testing.T) *[]string {
	t.Helper()
	old := sendCrashAlert
	var calls []string
	sendCrashAlert = func(subject, body string) {
		calls = append(calls, subject)
	}
	t.Cleanup(func() { sendCrashAlert = old })
	return &calls
}

// TestWriteCleanShutdownCreatesDataDir pins r2 #5: the marker lives under
// <cwd>/data and nothing creates that dir before the marker write.
func TestWriteCleanShutdownCreatesDataDir(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)

	WriteCleanShutdown()

	marker := filepath.Join(dir, "data", ".freezer-app-clean-stop")
	b, err := os.ReadFile(marker)
	if err != nil {
		t.Fatalf("clean-stop marker not written under newly created data dir: %v", err)
	}
	if string(b) != "clean-stop" {
		t.Fatalf("marker contents = %q, want %q", b, "clean-stop")
	}
}

// TestCheckCrashOnStartupFirstBootCreatesDataDirAndSentinel pins r2 #5: on
// a fresh install (no cwd/data) the first-boot sentinel write must create
// the directory instead of failing with ENOENT and silently losing the
// sentinel.
func TestCheckCrashOnStartupFirstBootCreatesDataDirAndSentinel(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	setEnabledAlertEnv(t)
	calls := stubCrashAlert(t)

	CheckCrashOnStartup()

	sentinel := filepath.Join(dir, "data", ".freezer-app-first-boot")
	if _, err := os.Stat(sentinel); err != nil {
		t.Fatalf("first-boot sentinel not written under newly created data dir: %v", err)
	}
	if len(*calls) != 0 {
		t.Fatalf("first boot must not send a crash alert, got %v", *calls)
	}
}

// TestCheckCrashOnStartupCleanMarkerSuppressesAlert guards the normal clean
// path: existing removable marker is consumed and no alert fires.
func TestCheckCrashOnStartupCleanMarkerSuppressesAlert(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	dataDir := filepath.Join(dir, "data")
	if err := os.MkdirAll(dataDir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, ".freezer-app-clean-stop"), []byte("clean-stop"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, ".freezer-app-first-boot"), []byte("initialized"), 0644); err != nil {
		t.Fatal(err)
	}
	setEnabledAlertEnv(t)
	calls := stubCrashAlert(t)

	CheckCrashOnStartup()

	if len(*calls) != 0 {
		t.Fatalf("clean shutdown marker must suppress crash alert, got %v", *calls)
	}
	if _, err := os.Stat(filepath.Join(dataDir, ".freezer-app-clean-stop")); !os.IsNotExist(err) {
		t.Fatalf("clean-stop marker was not consumed (stat err=%v)", err)
	}
}

// TestCheckCrashOnStartupMarkerRemovalFailureFailsClosed pins r2 #5: if the
// clean-stop marker exists but cannot be removed, the previous run must be
// treated as NOT clean (crash alert fires) instead of suppressing alerts
// forever.
func TestCheckCrashOnStartupMarkerRemovalFailureFailsClosed(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	dataDir := filepath.Join(dir, "data")
	// Make the marker a non-empty directory so Stat succeeds but Remove
	// fails (robust even when running as root, unlike chmod tricks).
	marker := filepath.Join(dataDir, ".freezer-app-clean-stop")
	if err := os.MkdirAll(marker, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(marker, "keep"), []byte("x"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dataDir, ".freezer-app-first-boot"), []byte("initialized"), 0644); err != nil {
		t.Fatal(err)
	}
	setEnabledAlertEnv(t)
	calls := stubCrashAlert(t)

	CheckCrashOnStartup()

	if len(*calls) != 1 {
		t.Fatalf("marker removal failure must fail closed and fire the crash alert once, got %v", *calls)
	}
	if !strings.Contains((*calls)[0], "Freezer-app recovered") {
		t.Fatalf("unexpected crash alert subject: %q", (*calls)[0])
	}
}

// ── main.go: WriteTimeout, panic JSON, failed-boot exit code ────────────

// TestNewHTTPServerWriteTimeoutCoversAuthDelayTiers pins the 70s
// WriteTimeout bump: the highest auth progressive-delay tier sleeps 60s
// inside the handler before writing its response.
func TestNewHTTPServerWriteTimeoutCoversAuthDelayTiers(t *testing.T) {
	srv := newHTTPServer("3000", http.NewServeMux(), context.Background())
	if srv.WriteTimeout != 70*time.Second {
		t.Fatalf("WriteTimeout = %v, want 70s (must exceed the 60s auth delay tier)", srv.WriteTimeout)
	}
	if srv.WriteTimeout <= 60*time.Second {
		t.Fatalf("WriteTimeout = %v must leave headroom over the 60s auth delay tier", srv.WriteTimeout)
	}
}

// TestRecoveryMiddlewarePanicReturnsJSON pins the panic Content-Type fix:
// the recovery middleware must answer with JSON via writeJSON, not
// http.Error's text/plain body that merely looked like JSON.
func TestRecoveryMiddlewarePanicReturnsJSON(t *testing.T) {
	h := recoveryMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		panic("boom")
	}))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/boom", nil))

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("body is not valid JSON (%v): %q", err, rec.Body.String())
	}
	if body["error"] != "internal server error" {
		t.Fatalf("error body = %q, want %q", body["error"], "internal server error")
	}
}

// TestFinishShutdownServerFailureSkipsCleanMarker pins the verify-first LOW
// finding "startup failure exits 0 with clean marker": a ListenAndServe
// failure must exit non-zero and must NOT write the clean-stop marker.
func TestFinishShutdownServerFailureSkipsCleanMarker(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	logger, buf := newBufferLogger()
	srv := &http.Server{Addr: "127.0.0.1:0"}

	code := finishShutdown(srv, nil, errors.New("listen tcp :3000: bind: address already in use"), logger)

	if code == 0 {
		t.Fatalf("failed boot exit code = 0, want non-zero")
	}
	if code != 1 {
		t.Fatalf("failed boot exit code = %d, want 1", code)
	}
	marker := filepath.Join(dir, "data", ".freezer-app-clean-stop")
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("clean-stop marker written on failed boot (stat err=%v)", err)
	}
	if !strings.Contains(buf.String(), "Startup failed") {
		t.Errorf("failed boot did not log the startup failure; output:\n%s", buf.String())
	}
}

// TestFinishShutdownCleanWritesMarkerAndReturnsZero guards the signal-driven
// shutdown path: clean marker written and exit code 0.
func TestFinishShutdownCleanWritesMarkerAndReturnsZero(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)
	logger, _ := newBufferLogger()
	srv := &http.Server{Addr: "127.0.0.1:0"}

	code := finishShutdown(srv, nil, nil, logger)

	if code != 0 {
		t.Fatalf("clean shutdown exit code = %d, want 0", code)
	}
	marker := filepath.Join(dir, "data", ".freezer-app-clean-stop")
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("clean-stop marker not written on clean shutdown: %v", err)
	}
}
