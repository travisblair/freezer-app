package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
)

const (
	bcryptCost        = 10 // OWASP minimum; ~60-100ms on Pi Zero W
	sessionTokenBytes = 32
)

// ── Password helpers ───────────────────────────────────────────────────

func hashPassword(plaintext string) (string, error) {
	bytes, err := bcrypt.GenerateFromPassword([]byte(plaintext), bcryptCost)
	if err != nil {
		return "", err
	}
	return string(bytes), nil
}

func checkPassword(hash, plaintext string) bool {
	return bcrypt.CompareHashAndPassword([]byte(hash), []byte(plaintext)) == nil
}

// rehashIfNeeded returns a new bcrypt hash if the stored hash uses a cost
// lower than the current bcryptCost. Returns empty string if no upgrade needed.
func rehashIfNeeded(storedHash, plaintext string) (string, error) {
	cost, err := bcrypt.Cost([]byte(storedHash))
	if err != nil || cost >= bcryptCost {
		return "", nil
	}
	bytes, err := bcrypt.GenerateFromPassword([]byte(plaintext), bcryptCost)
	if err != nil {
		return "", err
	}
	return string(bytes), nil
}

func generateSessionToken() (string, error) {
	b := make([]byte, sessionTokenBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// hashToken returns the SHA-256 hex digest of a session token.
// Tokens are stored hashed in the DB so a leak doesn't yield live credentials.
// The raw token lives only in the HttpOnly cookie.
func hashToken(token string) string {
	hash := sha256.Sum256([]byte(token))
	return hex.EncodeToString(hash[:])
}

// ── Auth rate limiting ──────────────────────────────────────────────────
//
// After authMaxFailures consecutive failures from an IP, subsequent
// attempts are progressively delayed before returning 401. The attacker
// sees no 429 — just an increasingly "slow" server. A concurrency cap
// (10 slots) bounds both the delayed sleeps and password checks:
// pre-threshold bursts bypass the delay (failures are recorded only
// after bcrypt returns) and would otherwise run unbounded concurrent
// cost-10 bcrypt work — an unauthenticated CPU DoS + guess amplifier.
// When slots are full, fall back to 429.

const (
	authMaxFailures = 5
	authDelaySlots  = 10
)

var (
	authFailCounts   = map[string]*authFailEntry{}
	authFailCountsMu sync.Mutex
	authDelaySem     = make(chan struct{}, authDelaySlots)
)

type authFailEntry struct {
	count    int
	lastFail time.Time
}

// authDelayDuration returns the sleep duration for a given failure count.
// Returns 0 for counts below authMaxFailures.
func authDelayDuration(failures int) time.Duration {
	switch {
	case failures < 5:
		return 0
	case failures == 5:
		return 2 * time.Second
	case failures == 6:
		return 5 * time.Second
	case failures == 7:
		return 15 * time.Second
	case failures == 8:
		return 30 * time.Second
	default:
		return 60 * time.Second
	}
}

// authShouldDelay checks whether this IP should be delayed, and if so
// claims a delay slot, sleeps, and releases it. Returns false if all
// delay slots are full (caller should return 429).
func authShouldDelay(ip string) bool {
	authFailCountsMu.Lock()
	entry, exists := authFailCounts[ip]
	if !exists || entry.count < authMaxFailures {
		authFailCountsMu.Unlock()
		return true // no delay needed, proceed normally
	}
	count := entry.count
	authFailCountsMu.Unlock()

	d := authDelayDuration(count)
	if d == 0 {
		return true
	}

	// Try to claim a delay slot
	select {
	case authDelaySem <- struct{}{}:
		GetLogger().Info("Auth delay: holding IP %s for %v (failure %d)",
			ip, d, count)
		time.Sleep(d)
		<-authDelaySem
		return true
	default:
		// Slots full — fall back to hard rate limit
		return false
	}
}

// claimBcryptSlot reserves one of the bounded authDelaySem slots for a
// password comparison. Returns false when all slots are busy (caller
// responds 429). Pre-threshold bursts all pass authShouldDelay and would
// otherwise run unbounded concurrent cost-10 bcrypt hashes.
func claimBcryptSlot() bool {
	select {
	case authDelaySem <- struct{}{}:
		return true
	default:
		return false
	}
}

func releaseBcryptSlot() {
	<-authDelaySem
}

func authRecordFailure(ip string) {
	authFailCountsMu.Lock()
	defer authFailCountsMu.Unlock()

	entry, exists := authFailCounts[ip]
	if !exists {
		entry = &authFailEntry{}
		authFailCounts[ip] = entry
	}
	entry.count++
	entry.lastFail = time.Now()
}

func authRecordSuccess(ip string) {
	authFailCountsMu.Lock()
	defer authFailCountsMu.Unlock()
	delete(authFailCounts, ip)
}

// authCleanup removes stale entries to prevent unbounded memory growth.
func authCleanup() {
	ticker := time.NewTicker(30 * time.Minute)
	defer ticker.Stop()
	for range ticker.C {
		authFailCountsMu.Lock()
		cutoff := time.Now().Add(-2 * time.Hour)
		for ip, entry := range authFailCounts {
			if entry.lastFail.Before(cutoff) {
				delete(authFailCounts, ip)
			}
		}
		authFailCountsMu.Unlock()
	}
}

// clearAuthRateLimiters resets the auth rate limit map. Test helper.
func clearAuthRateLimiters() {
	authFailCountsMu.Lock()
	authFailCounts = map[string]*authFailEntry{}
	authFailCountsMu.Unlock()
}

// ── Cookie helpers ─────────────────────────────────────────────────────

func getCookieName() string {
	if name := os.Getenv("COOKIE_NAME"); name != "" {
		return name
	}
	return "__Host-freezer_token"
}

func isSecure(r *http.Request) bool {
	if r.TLS != nil {
		return true
	}
	// Only trust X-Forwarded-Proto from the known loopback proxy (Tailscale
	// Funnel). A spoofed header from a LAN client must not influence the
	// cookie Secure flag.
	return r.Header.Get("X-Forwarded-Proto") == "https" && isTrustedProxy(r)
}

func setSessionCookie(w http.ResponseWriter, token string, r *http.Request) {
	name := getCookieName()
	// If using a __Host- prefixed cookie, Secure must be true unconditionally
	// per the cookie prefix spec — browsers silently drop it otherwise.
	secure := isSecure(r) || strings.HasPrefix(name, "__Host-")
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    token,
		Path:     "/",
		MaxAge:   30 * 24 * 60 * 60, // Match DB session ExpiresAt
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
	})
}

func clearSessionCookie(w http.ResponseWriter, r *http.Request) {
	name := getCookieName()
	// If using a __Host- prefixed cookie, Secure must be true unconditionally
	// per the cookie prefix spec — browsers silently drop it otherwise.
	secure := isSecure(r) || strings.HasPrefix(name, "__Host-")
	http.SetCookie(w, &http.Cookie{
		Name:     name,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
	})
}

func getSessionToken(r *http.Request) string {
	c, err := r.Cookie(getCookieName())
	if err != nil {
		return ""
	}
	return c.Value
}

// ── Handlers ───────────────────────────────────────────────────────────

// authHandler handles POST /api/auth — validates email/password and sets session cookie.
func authHandler(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "method not allowed"})
			return
		}

		// Cap request body: auth payloads (email + password) shouldn't exceed 64 KB
		r.Body = http.MaxBytesReader(w, r.Body, 64<<10)

		// Decode BEFORE authShouldDelay: the server's ReadTimeout (10s) is
		// shorter than the 15s/30s/60s delay tiers, so reading the body
		// after sleeping can hit the expired read deadline (especially when
		// the body exceeds net/http's 4 KB header buffer) and misreport a
		// valid request as "invalid JSON".
		var body struct {
			Email    string `json:"email"`
			Password string `json:"password"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON"})
			return
		}

		ip := clientIP(r)
		if !authShouldDelay(ip) {
			writeJSON(w, http.StatusTooManyRequests, map[string]string{
				"error": "Too many attempts. Try again later.",
			})
			return
		}

		body.Email = strings.TrimSpace(body.Email)
		if body.Email == "" || body.Password == "" {
			authRecordFailure(ip)
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
			return
		}

		var user User
		lookupErr := db.Where("email = ?", body.Email).First(&user).Error

		// Bound concurrent bcrypt: pre-threshold bursts all pass
		// authShouldDelay (failures are recorded only after bcrypt
		// returns), so without this claim a fresh IP can run unlimited
		// concurrent cost-10 hashes — unauthenticated CPU DoS and a burst
		// guess amplifier. Both checkPassword paths below run while one
		// authDelaySem slot is held; all slots busy → fail fast with 429.
		if !claimBcryptSlot() {
			writeJSON(w, http.StatusTooManyRequests, map[string]string{
				"error": "Too many attempts. Try again later.",
			})
			return
		}
		defer releaseBcryptSlot()

		if lookupErr != nil {
			authRecordFailure(ip)
			// Don't reveal whether the email exists — compare against a real bcrypt hash
			// to keep timing consistent with successful password checks.
			// Cost must match bcryptCost (10) — a cost-8 hash runs ~4x faster
			// and leaks whether the email exists via timing.
			checkPassword("$2a$10$kitPPtN6TG3UfkQdLToe1ueKOa9Z/XA8mSEO2Qri7k6fgwF8e7YxW", body.Password)
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
			return
		}

		if !checkPassword(user.PasswordHash, body.Password) {
			authRecordFailure(ip)
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
			return
		}

		// Transparently upgrade hashes that use an older cost factor.
		if rehashed, err := rehashIfNeeded(user.PasswordHash, body.Password); err == nil && rehashed != "" {
			if err := db.Model(&user).Update("password_hash", rehashed).Error; err != nil {
				GetLogger().Error("failed to persist rehashed password for user %d: %v", user.ID, err)
			}
		}

		authRecordSuccess(ip)

		token, err := generateSessionToken()
		if err != nil {
			GetLogger().Error("failed to generate session token: %v", err)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
			return
		}

		now := time.Now()
		session := Session{
			UserID:    user.ID,
			TokenHash: hashToken(token),
			CreatedAt: now,
			ExpiresAt: now.Add(30 * 24 * time.Hour),
			CreatedIP: clientIP(r),
		}
		if err := db.Create(&session).Error; err != nil {
			GetLogger().Error("failed to create session: %v", err)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
			return
		}
		setSessionCookie(w, token, r)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	}
}

// authCheckHandler handles GET /api/auth/check — verifies session token validity.
func authCheckHandler(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		token := getSessionToken(r)
		if token == "" {
			writeJSON(w, http.StatusOK, map[string]bool{"authenticated": false})
			return
		}

		var session Session
		now := time.Now()
		if err := db.Where("token_hash = ? AND expires_at > ?", hashToken(token), now).First(&session).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				writeJSON(w, http.StatusOK, map[string]bool{"authenticated": false})
			} else {
				// A transient DB error must not masquerade as "logged out" —
				// surface it so the failure is visible, not a silent logout.
				GetLogger().Error("auth check session lookup failed: %v", err)
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
			}
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"authenticated": true})
	}
}

// logoutHandler handles POST /api/auth/logout — clears the session.
func logoutHandler(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		token := getSessionToken(r)
		if token != "" {
			if err := db.Where("token_hash = ?", hashToken(token)).Delete(&Session{}).Error; err != nil {
				// The cookie is cleared regardless, but a failed revocation
				// leaves a valid token in the DB for up to 30 days — log it
				// loudly instead of diverging security state silently.
				GetLogger().Error("logout: failed to revoke session: %v", err)
			}
		}
		clearSessionCookie(w, r)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	}
}

// requireAuth is middleware that blocks unauthenticated requests.
// On success, injects the user ID and name into the request context
// so downstream handlers can log actions without re-querying the DB.
func requireAuth(db *gorm.DB, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := getSessionToken(r)
		if token == "" {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
			return
		}

		var session Session
		now := time.Now()
		if err := db.Where("token_hash = ? AND expires_at > ?", hashToken(token), now).First(&session).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
			} else {
				GetLogger().Error("requireAuth session lookup failed: %v", err)
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
			}
			return
		}

		// Load user name for audit logging
		var user User
		if err := db.First(&user, session.UserID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				// Session references a deleted user — treat as unauthenticated.
				writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
			} else {
				GetLogger().Error("requireAuth user lookup failed: %v", err)
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
			}
			return
		}

		ctx := context.WithValue(r.Context(), userContextKey, AuthUser{
			UserID: user.ID,
			Name:   user.Name,
		})
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

// csrfProtect is middleware that enforces CSRF protection on mutating endpoints.
// Requires Content-Type: application/json for POST/PUT/PATCH/DELETE requests.
// Simple forms cannot set this header across origins without a CORS preflight,
// providing effective CSRF defense when combined with SameSite=Strict cookies.
// On top of that it rejects cross-site browser requests outright: a present
// Origin must be same-origin with the request or accepted by trustedOrigin,
// and a missing Origin must not carry Sec-Fetch-Site: cross-site. Requests
// with neither header (curl/CLI clients) pass through.
// Request body size is capped separately by requestSizeLimitMiddleware in main.go.
func csrfProtect(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost || r.Method == http.MethodPut ||
			r.Method == http.MethodPatch || r.Method == http.MethodDelete {
			ct := r.Header.Get("Content-Type")
			// Require the header outright: an EMPTY Content-Type previously
			// passed this guard, which let cross-site bodyless POSTs through
			// (defense-in-depth only — SameSite=Strict is the real boundary,
			// but the guard shouldn't have an escape hatch it doesn't need).
			if !strings.HasPrefix(ct, "application/json") {
				writeJSON(w, http.StatusBadRequest, map[string]string{
					"error": "Content-Type must be application/json",
				})
				return
			}
			if origin := r.Header.Get("Origin"); origin != "" {
				if !originAllowed(r, origin) {
					writeJSON(w, http.StatusForbidden, map[string]string{
						"error": "origin not allowed",
					})
					return
				}
			} else if strings.EqualFold(r.Header.Get("Sec-Fetch-Site"), "cross-site") {
				// No Origin to inspect, but the browser reports the request
				// is cross-site — reject it as defense-in-depth.
				writeJSON(w, http.StatusForbidden, map[string]string{
					"error": "cross-site request not allowed",
				})
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// originAllowed reports whether the Origin header value is acceptable for
// this request. "null" (sandboxed iframes, data: URLs) is always rejected.
// An origin is allowed when it is same-origin with the request — matching
// scheme (https via TLS or a trusted-proxy X-Forwarded-Proto) and Host
// (host:port, case-insensitive) — or when the existing trustedOrigin CORS
// allowlist accepts it (local dev, private-LAN IPs, TRUSTED_ORIGIN).
func originAllowed(r *http.Request, origin string) bool {
	if strings.EqualFold(origin, "null") {
		return false
	}
	u, err := url.Parse(origin)
	if err == nil && u.Host != "" {
		scheme := "http"
		if isSecure(r) {
			scheme = "https"
		}
		if strings.EqualFold(u.Scheme, scheme) && strings.EqualFold(u.Host, r.Host) {
			return true
		}
	}
	return trustedOrigin(origin)
}
