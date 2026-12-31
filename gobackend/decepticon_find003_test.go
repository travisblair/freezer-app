package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// ── Helpers ─────────────────────────────────────────────────────────────

// csrfCall runs csrfProtect around a stub handler and reports the status
// code, whether the wrapped handler ran, and the JSON error message.
func csrfCall(t *testing.T, req *http.Request) (status int, called bool, errMsg string) {
	t.Helper()
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		w.WriteHeader(http.StatusOK)
	})
	rec := httptest.NewRecorder()
	csrfProtect(next).ServeHTTP(rec, req)
	var body struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	return rec.Code, called, body.Error
}

// jsonPost builds a POST request with a JSON content type.
func jsonPost(method, target string) *http.Request {
	req := httptest.NewRequest(method, target, strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	return req
}

// postShelf sends an authenticated POST /api/shelves with the given extra
// headers and returns the response.
func postShelf(t *testing.T, ts *httptest.Server, name string, headers map[string]string) *http.Response {
	t.Helper()
	payload, err := json.Marshal(map[string]interface{}{"name": name})
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, ts.URL+"/api/shelves", bytes.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	req.AddCookie(authCookie())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func shelfNameCount(t *testing.T, name string) int64 {
	t.Helper()
	db := OpenDB()
	var count int64
	if err := db.Model(&Shelf{}).Where("name = ?", name).Count(&count).Error; err != nil {
		t.Fatalf("count shelves: %v", err)
	}
	return count
}

// ── Unit: Origin validation ─────────────────────────────────────────────

func TestCsrfProtectRejectsCrossSiteOrigin(t *testing.T) {
	cases := []struct {
		name   string
		method string
		origin string
	}{
		{"evil host POST", http.MethodPost, "http://evil.example"},
		{"evil host PATCH", http.MethodPatch, "http://evil.example"},
		{"evil host PUT", http.MethodPut, "http://evil.example"},
		{"evil host DELETE", http.MethodDelete, "http://evil.example"},
		{"origin null", http.MethodPost, "null"},
		{"origin NULL uppercase", http.MethodPost, "NULL"},
		{"prefix confusion", http.MethodPost, "http://freezer.example.com.evil.example"},
		{"port mismatch", http.MethodPost, "http://freezer.example.com:3101"},
		{"scheme mismatch on http request", http.MethodPost, "https://freezer.example.com"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := jsonPost(tc.method, "http://freezer.example.com:3100/api/shelves")
			req.Header.Set("Origin", tc.origin)
			status, called, errMsg := csrfCall(t, req)
			if status != http.StatusForbidden {
				t.Fatalf("expected 403 for Origin %q, got %d", tc.origin, status)
			}
			if called {
				t.Fatal("handler must not run for rejected origin")
			}
			if errMsg != "origin not allowed" {
				t.Fatalf("expected 'origin not allowed' error body, got %q", errMsg)
			}
		})
	}
}

func TestCsrfProtectRejectsSecFetchSiteCrossSiteWithoutOrigin(t *testing.T) {
	for _, value := range []string{"cross-site", "Cross-Site", "CROSS-SITE"} {
		req := jsonPost(http.MethodPost, "http://freezer.example.com/api/shelves")
		req.Header.Set("Sec-Fetch-Site", value)
		status, called, errMsg := csrfCall(t, req)
		if status != http.StatusForbidden {
			t.Fatalf("expected 403 for Sec-Fetch-Site %q, got %d", value, status)
		}
		if called {
			t.Fatal("handler must not run for cross-site Sec-Fetch-Site")
		}
		if errMsg == "" {
			t.Fatal("expected JSON error body")
		}
	}
}

func TestCsrfProtectAllowsCurlStyleRequests(t *testing.T) {
	// No Origin, no Sec-Fetch-Site — curl/CLI clients must still pass.
	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete} {
		req := jsonPost(method, "http://freezer.example.com/api/shelves")
		status, called, _ := csrfCall(t, req)
		if status != http.StatusOK || !called {
			t.Fatalf("%s without Origin/Sec-Fetch-Site should pass, got %d (called=%v)", method, status, called)
		}
	}

	// Other Sec-Fetch-Site values (same-origin, none) pass when Origin is absent.
	for _, value := range []string{"same-origin", "none"} {
		req := jsonPost(http.MethodPost, "http://freezer.example.com/api/shelves")
		req.Header.Set("Sec-Fetch-Site", value)
		status, called, _ := csrfCall(t, req)
		if status != http.StatusOK || !called {
			t.Fatalf("Sec-Fetch-Site %q without Origin should pass, got %d (called=%v)", value, status, called)
		}
	}
}

func TestCsrfProtectAllowsSameOrigin(t *testing.T) {
	// Same scheme + Host (case-insensitive) passes.
	req := jsonPost(http.MethodPost, "http://freezer.example.com:3100/api/shelves")
	req.Header.Set("Origin", "http://Freezer.Example.com:3100")
	if status, called, _ := csrfCall(t, req); status != http.StatusOK || !called {
		t.Fatalf("expected same-origin request to pass, got %d (called=%v)", status, called)
	}

	// Direct TLS request: https origin matches, http origin does not.
	httpsReq := jsonPost(http.MethodPost, "https://freezer.example.com/api/shelves")
	httpsReq.Header.Set("Origin", "https://freezer.example.com")
	if status, called, _ := csrfCall(t, httpsReq); status != http.StatusOK || !called {
		t.Fatalf("expected same-origin https request to pass, got %d (called=%v)", status, called)
	}
	httpOrigin := jsonPost(http.MethodPost, "https://freezer.example.com/api/shelves")
	httpOrigin.Header.Set("Origin", "http://freezer.example.com")
	if status, called, _ := csrfCall(t, httpOrigin); status != http.StatusForbidden || called {
		t.Fatalf("expected http origin on https request to be rejected, got %d (called=%v)", status, called)
	}

	// Trusted proxy terminating TLS (X-Forwarded-Proto: https from loopback).
	proxied := jsonPost(http.MethodPost, "/api/shelves")
	proxied.Host = "freezer.tailnet.ts.net"
	proxied.RemoteAddr = "127.0.0.1:54321"
	proxied.Header.Set("X-Forwarded-Proto", "https")
	proxied.Header.Set("Origin", "https://freezer.tailnet.ts.net")
	if status, called, _ := csrfCall(t, proxied); status != http.StatusOK || !called {
		t.Fatalf("expected trusted-proxy https same-origin to pass, got %d (called=%v)", status, called)
	}

	// Same request but from an untrusted peer: X-Forwarded-Proto is ignored,
	// so the request scheme stays http and the https origin must not match.
	untrusted := jsonPost(http.MethodPost, "/api/shelves")
	untrusted.Host = "freezer.tailnet.ts.net"
	untrusted.RemoteAddr = "192.168.1.50:54321"
	untrusted.Header.Set("X-Forwarded-Proto", "https")
	untrusted.Header.Set("Origin", "https://freezer.tailnet.ts.net")
	if status, called, _ := csrfCall(t, untrusted); status != http.StatusForbidden || called {
		t.Fatalf("expected untrusted-proxy https origin to be rejected, got %d (called=%v)", status, called)
	}
}

func TestCsrfProtectAllowsTrustedOrigin(t *testing.T) {
	// Local dev (vite) and private-LAN origins are accepted by trustedOrigin
	// even when they are not same-origin with the request Host.
	for _, origin := range []string{"http://localhost:5173", "http://127.0.0.1:5173", "http://192.168.1.50:5173"} {
		req := jsonPost(http.MethodPost, "http://freezer.example.com/api/shelves")
		req.Header.Set("Origin", origin)
		if status, called, _ := csrfCall(t, req); status != http.StatusOK || !called {
			t.Fatalf("expected trusted origin %q to pass, got %d (called=%v)", origin, status, called)
		}
	}

	// TRUSTED_ORIGIN pins the allowlist to exactly one origin.
	t.Setenv("TRUSTED_ORIGIN", "https://freezer.tail-abc.ts.net")
	req := jsonPost(http.MethodPost, "http://freezer.example.com/api/shelves")
	req.Header.Set("Origin", "https://freezer.tail-abc.ts.net")
	if status, called, _ := csrfCall(t, req); status != http.StatusOK || !called {
		t.Fatalf("expected TRUSTED_ORIGIN to pass, got %d (called=%v)", status, called)
	}
	req = jsonPost(http.MethodPost, "http://freezer.example.com/api/shelves")
	req.Header.Set("Origin", "http://localhost:5173")
	if status, called, _ := csrfCall(t, req); status != http.StatusForbidden || called {
		t.Fatalf("expected localhost to be rejected when TRUSTED_ORIGIN is pinned, got %d (called=%v)", status, called)
	}
}

func TestCsrfProtectContentTypeGateStillAppliesFirst(t *testing.T) {
	// Cross-site Origin plus a non-JSON Content-Type must still produce the
	// 400 content-type error, proving the content-type gate runs first.
	for _, ct := range []string{"", "text/plain", "application/x-www-form-urlencoded"} {
		req := httptest.NewRequest(http.MethodPost, "http://freezer.example.com/api/shelves", strings.NewReader(`{}`))
		if ct != "" {
			req.Header.Set("Content-Type", ct)
		}
		req.Header.Set("Origin", "http://evil.example")
		status, called, errMsg := csrfCall(t, req)
		if status != http.StatusBadRequest {
			t.Fatalf("Content-Type %q: expected 400, got %d", ct, status)
		}
		if called {
			t.Fatal("handler must not run")
		}
		if errMsg != "Content-Type must be application/json" {
			t.Fatalf("Content-Type %q: unexpected error %q", ct, errMsg)
		}
	}
}

func TestCsrfProtectSafeMethodsUnaffected(t *testing.T) {
	// Safe methods skip both gates even with a hostile Origin.
	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodOptions} {
		req := httptest.NewRequest(method, "http://freezer.example.com/api/shelves", nil)
		req.Header.Set("Origin", "http://evil.example")
		req.Header.Set("Sec-Fetch-Site", "cross-site")
		status, called, _ := csrfCall(t, req)
		if status != http.StatusOK || !called {
			t.Fatalf("%s with evil Origin must be unaffected, got %d (called=%v)", method, status, called)
		}
	}
}

// ── Integration: real routes ────────────────────────────────────────────

func TestCsrfProtectRouteCrossSiteOriginNoStateChange(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	name := fmt.Sprintf("csrf-evil-%d", time.Now().UnixNano())
	resp := postShelf(t, ts, name, map[string]string{"Origin": "http://evil.example"})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-site Origin on POST /api/shelves, got %d", resp.StatusCode)
	}
	var body struct {
		Error string `json:"error"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode error body: %v", err)
	}
	if body.Error != "origin not allowed" {
		t.Fatalf("expected 'origin not allowed', got %q", body.Error)
	}
	if n := shelfNameCount(t, name); n != 0 {
		t.Fatalf("rejected cross-site request must not create a shelf, found %d rows", n)
	}
}

func TestCsrfProtectRouteSecFetchSiteCrossSiteNoStateChange(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	name := fmt.Sprintf("csrf-sfs-%d", time.Now().UnixNano())
	resp := postShelf(t, ts, name, map[string]string{"Sec-Fetch-Site": "cross-site"})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for Sec-Fetch-Site: cross-site on POST /api/shelves, got %d", resp.StatusCode)
	}
	if n := shelfNameCount(t, name); n != 0 {
		t.Fatalf("rejected cross-site request must not create a shelf, found %d rows", n)
	}
}

func TestCsrfProtectRouteCurlStylePasses(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	name := fmt.Sprintf("csrf-curl-%d", time.Now().UnixNano())
	resp := postShelf(t, ts, name, nil)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for curl-style POST /api/shelves, got %d", resp.StatusCode)
	}
	if n := shelfNameCount(t, name); n != 1 {
		t.Fatalf("expected shelf to be created, found %d rows", n)
	}
}

func TestCsrfProtectRouteTrustedOriginPasses(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	name := fmt.Sprintf("csrf-trusted-%d", time.Now().UnixNano())
	resp := postShelf(t, ts, name, map[string]string{"Origin": "http://localhost:5173"})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for trusted origin on POST /api/shelves, got %d", resp.StatusCode)
	}
}

func TestCsrfProtectRouteGetWithEvilOriginUnaffected(t *testing.T) {
	ts := newTestServer(t)
	defer ts.Close()

	req, err := http.NewRequest(http.MethodGet, ts.URL+"/api/shelves", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", "http://evil.example")
	req.AddCookie(authCookie())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET with cross-site Origin must be unaffected, got %d", resp.StatusCode)
	}
}
