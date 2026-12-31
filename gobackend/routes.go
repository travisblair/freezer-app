package main

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"
)

// ── Global rate limiter ─────────────────────────────────────────────────
//
// Simple token-bucket per-IP rate limiter applied to all authenticated
// mutating endpoints.  Read endpoints are not rate-limited (auth-gated
// only).  Auth endpoint has its own progressive-delay tarpit instead.

const (
	rateLimitPerSecond = 5
	rateLimitBurst     = 10
)

var (
	rateLimiters   = map[string]*rateBucket{}
	rateLimitersMu sync.Mutex
)

type rateBucket struct {
	tokens   float64
	lastSeen time.Time
}

// globalRateLimit rejects requests that exceed the per-IP rate limit.
func globalRateLimit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ip := clientIP(r)
		if ip == "" {
			next.ServeHTTP(w, r)
			return
		}

		rateLimitersMu.Lock()
		bucket, exists := rateLimiters[ip]
		now := time.Now()
		if !exists {
			bucket = &rateBucket{tokens: float64(rateLimitBurst), lastSeen: now}
			rateLimiters[ip] = bucket
		} else {
			elapsed := now.Sub(bucket.lastSeen).Seconds()
			bucket.tokens += elapsed * float64(rateLimitPerSecond)
			if bucket.tokens > float64(rateLimitBurst) {
				bucket.tokens = float64(rateLimitBurst)
			}
			bucket.lastSeen = now
		}

		allowed := bucket.tokens >= 1
		if allowed {
			bucket.tokens--
		}
		rateLimitersMu.Unlock()

		if !allowed {
			writeJSON(w, http.StatusTooManyRequests, map[string]string{
				"error": "Rate limit exceeded. Please slow down.",
			})
			return
		}
		next.ServeHTTP(w, r)
	})
}

// clientIP extracts the client IP from the request.
// X-Forwarded-For is only trusted when RemoteAddr is the Tailscale Funnel
// proxy (running on localhost). On LAN, RemoteAddr is used directly to
// prevent spoofing of rate-limit and auth-delay bypasses.
func clientIP(r *http.Request) string {
	if fwd := r.Header.Get("X-Forwarded-For"); fwd != "" && isTrustedProxy(r) {
		// The trusted proxy APPENDS the real client IP, so the LAST
		// element is the one we trust — the leftmost is client-supplied
		// and attacker-controlled (rotating it defeated rate limiting).
		// Skip empty elements: a malformed header like ",1.2.3.4" used
		// to yield "" as the bucket key and bypass throttling entirely.
		parts := strings.Split(fwd, ",")
		for i := len(parts) - 1; i >= 0; i-- {
			if ip := strings.TrimSpace(parts[i]); ip != "" {
				return ip
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr // no port, or malformed
	}
	return host
}

// isTrustedProxy returns true when the request comes from a proxy we trust
// to set X-Forwarded-For (e.g., Tailscale Funnel running on localhost).
func isTrustedProxy(r *http.Request) bool {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	return host == "127.0.0.1" || host == "::1"
}

// ── Scanner tarpit ──────────────────────────────────────────────────────
//
// Automated scanners probe for .env, .git/config, wp-admin, and similar
// paths.  Instead of serving a 200 (SPA fallback) or 404, we stream a slow
// JSON response that ties up their connection for up to 10 minutes.
//
// This is INTENTIONALLY adversarial.  We are trading bounded server
// resources for scanner friction — a reasonable choice for a personal
// home server.  The fake JSON contains no real config, secrets, or file
// contents.  It looks like what scanners want to see, and wastes their time.
//
// Resource caps (Pi Zero safe):
//   - 5 concurrent tarpit connections (buffered channel semaphore)
//   - 512 bytes flushed every 1s
//   - Max 10 minutes per connection
//   - ~300 KB per connection, ~1.5 MB worst-case total
//   - When all slots are full, new probes hang (BOUNDED: 32 waiters,
//     10-minute ceiling each; beyond that an instant 200 as the valve)
//   - Context cancellation on client disconnect or server shutdown

var tarpitSlots = make(chan struct{}, 5)

// tarpitWaitSlots bounds the slot-exhausted path: at most this many
// probes may hang waiting; the overflow gets the instant empty 200 as a
// pressure valve (bounded resource use on the Pi Zero W).
var tarpitWaitSlots = make(chan struct{}, 32)

// scannerProbes are paths that automated vulnerability scanners commonly
// probe.  Add more as you discover them in the logs.
var scannerProbes = map[string]bool{
	"/.env":              true,
	"/.env.backup":       true,
	"/.env.bak":          true,
	"/.env.local":        true,
	"/.env.production":   true,
	"/.env.development":  true,
	"/.git/config":       true,
	"/.git/HEAD":         true,
	"/wp-admin":          true,
	"/wp-admin/":         true,
	"/wp-login.php":      true,
	"/admin":             true,
	"/admin/":            true,
	"/phpmyadmin":        true,
	"/phpMyAdmin":        true,
	"/.aws/credentials":  true,
	"/.ssh/id_rsa":       true,
	"/config.json":       true,
	"/backup":            true,
	"/backup/":           true,
	"/.dockerenv":        true,
	"/actuator/health":   true,
	"/.vscode/sftp.json": true,
}

// isScannerProbe reports whether path targets a known scanner probe.
// Exact-path lookup alone let trailing-slash variants ("/.env/") slip
// through to the instant SPA fallback 200 instead of the tarpit, so a
// single trailing slash is stripped before matching. The probe list and
// the tarpit itself are unchanged.
func isScannerProbe(path string) bool {
	if scannerProbes[path] {
		return true
	}
	trimmed := strings.TrimSuffix(path, "/")
	return trimmed != path && scannerProbes[trimmed]
}

// tarpitWriteTimeout bounds each individual tarpit write/flush. The
// server's global WriteTimeout would cut off the 10-minute drip, so the
// tarpit arms its own deadline per write instead of clearing the deadline
// entirely: a zero deadline lets a peer that stops reading block
// Write/Flush forever and pin a tarpit slot past the documented 10-minute
// ceiling (house rule: bounded, not infinite). 5s is ample for the 1s
// drip cadence.
const tarpitWriteTimeout = 5 * time.Second

// serveTarpit streams a slow JSON response to waste a scanner's time.
// Callers should check scannerProbes before invoking — this does not
// re-check.
func serveTarpit(w http.ResponseWriter, r *http.Request) {
	rc := http.NewResponseController(w)

	// Claim a slot. If none are free, hang the connection WITHOUT
	// consuming a slot — a bare return would let net/http complete the
	// response as an instant empty 200, which scanners read as "path
	// exists". Hanging keeps the documented degradation policy: the
	// scanner waits until ITS timeout fires. Request contexts are
	// canceled on client disconnect and (via BaseContext) on shutdown.
	select {
	case tarpitSlots <- struct{}{}:
		defer func() { <-tarpitSlots }()
	default:
		// All slots busy: hang the connection WITHOUT consuming a tarpit
		// slot — a bare return would let net/http complete the response
		// as an instant empty 200, which scanners read as "path exists".
		// Bounded by the waiter cap + 10-minute ceiling so a hostile
		// client can't exhaust fds/goroutines; overflow gets the 200 as
		// the valve.
		select {
		case tarpitWaitSlots <- struct{}{}:
			defer func() { <-tarpitWaitSlots }()
			select {
			case <-r.Context().Done():
			case <-time.After(10 * time.Minute):
			}
		default:
			// waiter cap exceeded — instant empty 200 (bounded)
		}
		return
	}

	if _, ok := w.(http.Flusher); !ok {
		// No streaming support (HTTP/1.0 or proxy).  Fall back to
		// a single large JSON array — still wasteful for scanners
		// but won't hold a connection open. Each write still gets a
		// bounded deadline so a stalled reader cannot block forever.
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		for i := 0; i < 600; i++ {
			_ = rc.SetWriteDeadline(time.Now().Add(tarpitWriteTimeout))
			if _, err := fmt.Fprintf(w,
				`{"status":"ok","config":{"env":"production","debug":false,"version":"%d.%d.%d","node":"%s"},"timestamp":"%s"}`+"\n",
				i/100, i%100, i,
				r.RemoteAddr,
				time.Now().UTC().Format(time.RFC3339Nano),
			); err != nil {
				return
			}
		}
		_ = rc.SetWriteDeadline(time.Now().Add(tarpitWriteTimeout))
		fmt.Fprintf(w, `{"status":"ok","complete":true}`+"\n")
		return
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)

	start := time.Now()
	deadline := start.Add(10 * time.Minute)
	chunk := 0
	for time.Now().Before(deadline) {
		// Detect client disconnect
		select {
		case <-r.Context().Done():
			elapsed := time.Since(start).Round(time.Second)
			GetLogger().Info("🪤 TARPIT BAILED | %s | %d chunks | %v",
				r.URL.Path, chunk, elapsed)
			return
		default:
		}

		chunk++
		payload := fmt.Sprintf(
			`{"status":"ok","config":{"env":"production","debug":false,"version":"%d.%d.%d","node":"%s"},"timestamp":"%s"}`+"\n",
			chunk/100, chunk%100, chunk,
			r.RemoteAddr,
			time.Now().UTC().Format(time.RFC3339Nano),
		)
		// Re-arm a bounded deadline before every write: the global
		// WriteTimeout is too short for the 10-minute drip, but a zero
		// deadline would let a non-reading peer block Write/Flush forever
		// and pin a slot indefinitely. If the peer stalls past 5s the
		// write/flush fails and we release the slot now.
		_ = rc.SetWriteDeadline(time.Now().Add(tarpitWriteTimeout))
		if _, err := w.Write([]byte(payload)); err != nil {
			elapsed := time.Since(start).Round(time.Second)
			GetLogger().Info("🪤 TARPIT BAILED | %s | %d chunks | %v (write: %v)",
				r.URL.Path, chunk, elapsed, err)
			return
		}
		if err := rc.Flush(); err != nil {
			elapsed := time.Since(start).Round(time.Second)
			GetLogger().Info("🪤 TARPIT BAILED | %s | %d chunks | %v (flush: %v)",
				r.URL.Path, chunk, elapsed, err)
			return
		}
		// Sleep for 1s, but abort immediately if client disconnects or server shuts down
		select {
		case <-r.Context().Done():
			elapsed := time.Since(start).Round(time.Second)
			GetLogger().Info("🪤 TARPIT BAILED | %s | %d chunks | %v",
				r.URL.Path, chunk, elapsed)
			return
		case <-time.After(1 * time.Second):
		}
	}
	// Graceful close — scanner thinks the transfer completed
	_ = rc.SetWriteDeadline(time.Now().Add(tarpitWriteTimeout))
	fmt.Fprintf(w, `{"status":"ok","complete":true}`+"\n")
	_ = rc.Flush()

	elapsed := time.Since(start).Round(time.Second)
	GetLogger().Info("🪤 TARPIT COMPLETE | %s | %d chunks | %v",
		r.URL.Path, chunk, elapsed)
}

// clearRateLimiters resets all rate limiter state. Used in tests to prevent
// cross-test contamination from the shared per-IP token buckets.
func clearRateLimiters() {
	rateLimitersMu.Lock()
	rateLimiters = map[string]*rateBucket{}
	rateLimitersMu.Unlock()
}

// startRateLimiterCleanup periodically evicts stale entries from the
// rate-limiter map to prevent unbounded memory growth from scanner traffic.
func startRateLimiterCleanup() {
	ticker := time.NewTicker(30 * time.Minute)
	defer ticker.Stop()
	for range ticker.C {
		rateLimitersMu.Lock()
		cutoff := time.Now().Add(-2 * time.Hour)
		for ip, bucket := range rateLimiters {
			if bucket.lastSeen.Before(cutoff) {
				delete(rateLimiters, ip)
			}
		}
		rateLimitersMu.Unlock()
	}
}

// startSessionCleanup periodically deletes expired sessions.
func startSessionCleanup(db *gorm.DB) {
	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()
	for range ticker.C {
		if err := db.Where("expires_at < ?", time.Now()).Delete(&Session{}).Error; err != nil {
			// Expired rows persist until the next tick; every auth query
			// filters on expires_at so there's no security impact — but a
			// silent failure hides table growth.
			GetLogger().Error("session cleanup failed: %v", err)
		}
	}
}

// setupRoutes registers all API routes and static file serving on mux.
// This is shared between main.go (production) and main_test.go (tests).
func setupRoutes(mux *http.ServeMux, db *gorm.DB) {
	// Public endpoints
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		// Cheap liveness check — no DB ping. This endpoint is hit by the
		// frontend's offline banner retry and third-party health-checkers.
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /api/auth/check", authCheckHandler(db))
	// Login requires the same JSON Content-Type guard as every other
	// mutation: a cross-site simple-form POST (text/plain) cannot set
	// that header, so this blocks login CSRF; SameSite=Strict remains
	// the real boundary.
	mux.Handle("POST /api/auth", csrfProtect(authHandler(db)))
	// Logout is a mutation too: it needs auth (so an attacker can't
	// anonymously trigger it), the shared rate limiter, and CSRF
	// protection like every other POST.
	mux.Handle("POST /api/auth/logout", requireAuth(db, globalRateLimit(csrfProtect(logoutHandler(db)))))

	// robots.txt — tell crawlers to stay out
	mux.HandleFunc("GET /robots.txt", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("User-agent: *\nDisallow: /\n"))
	})

	// Catch-all for unmatched /api/ paths — return JSON 404
	mux.HandleFunc("GET /api/", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not found"})
	})

	// Auth-protected read endpoints
	mux.Handle("GET /api/items", requireAuth(db, http.HandlerFunc(handleListItems(db))))
	mux.Handle("GET /api/item/barcode/{barcode}", requireAuth(db, http.HandlerFunc(handleLookupBarcode(db))))
	mux.Handle("GET /api/search-items", requireAuth(db, http.HandlerFunc(handleSearchItems(db))))
	mux.Handle("GET /api/export", requireAuth(db, http.HandlerFunc(handleExport(db))))

	// Auth-protected mutating endpoints — CSRF + rate limiter
	mux.Handle("POST /api/item/scan", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleScan(db))))))
	mux.Handle("POST /api/item/restock", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleRestock(db))))))
	mux.Handle("POST /api/item/create", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleCreate(db))))))
	mux.Handle("POST /api/item/link-barcode", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleLinkBarcode(db))))))
	mux.Handle("PATCH /api/item/{id}", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleUpdateItem(db))))))
	mux.Handle("POST /api/items/bulk-delete", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleBulkDelete(db))))))
	mux.Handle("DELETE /api/item/barcode/{barcode}", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleDeleteByBarcode(db))))))
	mux.Handle("DELETE /api/item/hard/{id}", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleHardDelete(db))))))

	// Shelf endpoints
	mux.Handle("GET /api/shelves", requireAuth(db, http.HandlerFunc(handleListShelves(db))))
	mux.Handle("POST /api/shelves", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleCreateShelf(db))))))
	mux.Handle("PATCH /api/shelf/{id}", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleUpdateShelf(db))))))
	mux.Handle("DELETE /api/shelf/{id}", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleDeleteShelf(db))))))
	mux.Handle("POST /api/shelves/reorder", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleReorderShelves(db))))))

	// List endpoints
	mux.Handle("GET /api/lists", requireAuth(db, http.HandlerFunc(handleListLists(db))))
	mux.Handle("POST /api/lists", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleCreateList(db))))))
	mux.Handle("PATCH /api/lists/{id}", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleUpdateList(db))))))
	mux.Handle("DELETE /api/lists/{id}", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleDeleteList(db))))))

	// ItemShelf endpoints
	mux.Handle("PATCH /api/item-shelf/{id}", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleSetShelfCount(db))))))
	mux.Handle("POST /api/item-shelf/move", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handleMoveItem(db))))))

	// Notification endpoints
	mux.Handle("GET /api/notifications", requireAuth(db, http.HandlerFunc(handleNotifications(db))))
	// Per-user notification read watermark (server-side source of truth).
	// Parent glue: handlers live in notifications.go (1214-notif-log wave).
	mux.Handle("GET /api/notifications/last_read", requireAuth(db, http.HandlerFunc(handleGetNotificationLastRead(db))))
	mux.Handle("PUT /api/notifications/last_read", requireAuth(db, globalRateLimit(csrfProtect(http.HandlerFunc(handlePutNotificationLastRead(db))))))

	// Serve static frontend build (SPA fallback).
	// Scanner probes for .env, .git, wp-admin etc. get the tarpit.
	frontendDist := findFrontendDist()
	if dist, err := os.Stat(frontendDist); err == nil && dist.IsDir() {
		fs := http.FileServer(http.Dir(frontendDist))
		mux.Handle("GET /", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// Tarpit known scanner paths before anything else
			if isScannerProbe(r.URL.Path) {
				// clientIP() applies the trusted-proxy gate — the raw
				// X-Forwarded-For header is attacker-controlled, so logging
				// it as "real-ip" poisoned forensics.
				GetLogger().Info("🪤 TARPIT | %s | real-ip=%s | UA=%s | Accept-Language=%s",
					r.URL.Path, clientIP(r), r.UserAgent(), r.Header.Get("Accept-Language"))
				serveTarpit(w, r)
				return
			}

			// Strip leading / so filepath.Join doesn't treat
			// r.URL.Path as absolute and drop frontendDist.
			relPath := strings.TrimPrefix(r.URL.Path, "/")
			path := filepath.Join(frontendDist, relPath)

			// Never cache index.html or sw.js — forces iOS PWA to re-fetch
			// and discover new hashed JS/CSS assets on every load.
			if r.URL.Path == "/" || relPath == "index.html" || relPath == "sw.js" {
				w.Header().Set("Cache-Control", "no-cache")
			}

			if _, err := os.Stat(path); os.IsNotExist(err) && !strings.HasPrefix(r.URL.Path, "/api/") {
				w.Header().Set("Cache-Control", "no-cache")
				http.ServeFile(w, r, filepath.Join(frontendDist, "index.html"))
				return
			}
			fs.ServeHTTP(w, r)
		}))
	}
}

// findFrontendDist locates the Vite build output relative to the binary.
func findFrontendDist() string {
	candidates := []string{
		"frontend/dist",
		"../frontend/dist",
		"../../frontend/dist",
	}
	for _, c := range candidates {
		if info, err := os.Stat(c); err == nil && info.IsDir() {
			return c
		}
	}
	return "frontend/dist"
}
