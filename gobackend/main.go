package main

import (
	"bufio"
	"context"
	"database/sql"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// startupTime is captured when the server starts, used by heartbeatStatus.
var startupTime time.Time

func main() {
	// --hash-password: read a password from stdin, print the bcrypt hash, and exit.
	if len(os.Args) > 1 && os.Args[1] == "--hash-password" {
		hashPasswordCmd()
		return
	}

	// Initialize the structured logger first — everything else uses it.
	logger := GetLogger()

	// Crash detection reads/writes <cwd>/data (clean-stop marker and
	// first-boot sentinel), but nothing created that directory before
	// CheckCrashOnStartup — OpenDB only creates its own DB directory
	// afterwards, and DB_PATH may point elsewhere. Create it up front.
	if err := ensureMarkerDir(markerPath()); err != nil {
		logger.Error("failed to create crash-marker directory: %v", err)
	}

	// Check if the previous run crashed (missing clean-shutdown marker).
	// Sends an alert if so.
	CheckCrashOnStartup()

	db := OpenDB()

	// Graceful shutdown plumbing. signal.NotifyContext fans the shutdown
	// signal out to EVERY waiter via ctx.Done() — the previous shared
	// `stop` channel was selected on by main, the watchdog, AND the
	// heartbeat goroutine, and a channel receive wakes exactly one waiter:
	// 2/3 of SIGTERMs were consumed by a helper goroutine and main never
	// saw them (no clean shutdown, no clean-stop marker, false crash alert
	// on next boot). Aug 2026 audit.
	shutdownCtx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	sqlDB, err := db.DB()
	if err != nil {
		logger.Fatal("failed to get underlying sql.DB: %v", err)
	}
	serverErr := make(chan error, 1)

	mux := http.NewServeMux()
	setupRoutes(mux, db)

	// Wrap with middleware: security headers → request logging → CORS → panic recovery
	handler := securityHeadersMiddleware(
		requestLoggingMiddleware(
			corsMiddleware(
				recoveryMiddleware(mux),
			),
		),
	)

	port := os.Getenv("PORT")
	if port == "" {
		port = "3000"
	}

	srv := newHTTPServer(port, requestSizeLimitMiddleware(handler), shutdownCtx)

	// Track startup time for heartbeat — set BEFORE the goroutines launch
	// so heartbeatStatus() never races the write.
	startupTime = time.Now()

	// Systemd watchdog integration
	go func() {
		defer func() {
			if r := recover(); r != nil {
				logger.Error("Watchdog goroutine panicked: %v", r)
			}
		}()
		startWatchdog(shutdownCtx.Done())
	}()

	// Heartbeat alerts (every 6 hours, first after 5 minutes)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				logger.Error("Heartbeat goroutine panicked: %v", r)
			}
		}()
		StartHeartbeat(shutdownCtx.Done(), heartbeatStatus)
	}()

	// Auth rate-limit map cleanup (prevents unbounded memory growth)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				logger.Error("Auth cleanup goroutine panicked: %v", r)
			}
		}()
		authCleanup()
	}()

	go func() {
		defer func() {
			if r := recover(); r != nil {
				logger.Error("Rate limiter cleanup goroutine panicked: %v", r)
			}
		}()
		startRateLimiterCleanup()
	}()

	go func() {
		defer func() {
			if r := recover(); r != nil {
				logger.Error("Session cleanup goroutine panicked: %v", r)
			}
		}()
		startSessionCleanup(db)
	}()

	// Run server in background so we can wait for shutdown signal
	go func() {
		logger.Info("Freezer app server running on http://localhost:%s", port)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			// Don't os.Exit here — that bypasses all graceful shutdown.
			// Send the error to the main goroutine which runs cleanup.
			select {
			case serverErr <- err:
			default:
			}
		}
	}()

	// Wait for termination signal or server error
	var serverFailure error
	select {
	case <-shutdownCtx.Done():
		logger.Info("Shutdown signal received, shutting down gracefully...")
	case err := <-serverErr:
		serverFailure = err
		logger.Error("Server stopped unexpectedly: %v (shutting down)", err)
	}

	if code := finishShutdown(srv, sqlDB, serverFailure, logger); code != 0 {
		os.Exit(code)
	}
}

// finishShutdown performs the graceful cleanup after the main select and
// returns the process exit code. A signal-driven shutdown is clean: write
// the clean-stop marker and return 0. A server failure (bind/startup
// error) is a failed boot: skip the marker so the next start treats it as
// a crash and raises the alert, and return non-zero so systemd
// Restart=on-failure actually restarts the service. The old code fell
// through on ListenAndServe errors to exit 0 with a clean-stop marker,
// which both suppressed restarts and suppressed crash alerting.
func finishShutdown(srv *http.Server, sqlDB *sql.DB, serverFailure error, logger *AppLogger) int {
	// Notify systemd we're stopping
	notifyWatchdog("STOPPING=1")

	// Stop accepting new requests, drain in-flight with a deadline
	drainCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := srv.Shutdown(drainCtx); err != nil {
		logger.Error("HTTP server shutdown error: %v", err)
	}

	// Close database cleanly
	if sqlDB != nil {
		if err := sqlDB.Close(); err != nil {
			logger.Error("Database close error: %v", err)
		}
	}

	if serverFailure != nil {
		logger.Error("Startup failed: %v — exiting non-zero without clean-stop marker", serverFailure)
		// Close log file (also stops rotation goroutine)
		logger.Close()
		return 1
	}

	// Write clean-shutdown marker so next startup knows this was intentional
	WriteCleanShutdown()

	// Close log file (also stops rotation goroutine)
	logger.Close()

	logger.Info("Server stopped.")
	return 0
}

// recoveryMiddleware catches panics in any handler and returns 500.
// Logs the triggering request details for crash forensics.
func recoveryMiddleware(next http.Handler) http.Handler {
	logger := GetLogger()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				logger.Error("PANIC RECOVERED | %s %s | remote=%s | UA=%s | panic=%v\n%s",
					r.Method, r.URL.Path, r.RemoteAddr, truncate(r.UserAgent(), 100), rec, debug.Stack())
				// JSON via writeJSON so Content-Type matches the body —
				// http.Error advertised text/plain for a JSON-looking blob.
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
			}
		}()
		next.ServeHTTP(w, r)
	})
}

// securityHeadersMiddleware sets defensive HTTP security headers on every response.
// Applied outermost so all responses include these headers.
// HSTS is only set on HTTPS connections to avoid poisoning localhost.
func securityHeadersMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// HSTS is set when the request is HTTPS directly OR arrives via a
		// trusted proxy that terminated TLS (Tailscale Funnel speaks plain
		// HTTP to :3000, so r.TLS is nil for every real production request —
		// the old r.TLS-only check was dead code).
		if r.TLS != nil || (r.Header.Get("X-Forwarded-Proto") == "https" && isTrustedProxy(r)) {
			w.Header().Set("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Referrer-Policy", "same-origin")
		// CSP allows same-origin resources and Pico CSS CDN for styles.
		// script-src uses 'self' only; SolidJS does not require unsafe-eval.
		w.Header().Set("Content-Security-Policy",
			"default-src 'self'; "+
				"script-src 'self'; "+
				"style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; "+
				"img-src 'self' data: blob:; "+
				"connect-src 'self'; "+
				"font-src 'self'; "+
				"media-src 'self' blob:; "+
				"object-src 'none'; "+
				"base-uri 'self'; "+
				"form-action 'self'")
		w.Header().Set("X-Permitted-Cross-Domain-Policies", "none")
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}

// corsMiddleware applies CORS headers for same-origin and trusted origins.
func corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin == "" {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Vary", "Origin")
		if trustedOrigin(origin) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Credentials", "true")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func trustedOrigin(origin string) bool {
	// If TRUSTED_ORIGIN is set, ONLY that exact origin is allowed.
	// This pins CORS to your specific Tailscale Funnel hostname instead
	// of trusting every *.ts.net domain.
	if trusted := os.Getenv("TRUSTED_ORIGIN"); trusted != "" {
		return origin == trusted
	}

	// Local dev (must match exact host:port pattern to prevent prefix confusion)
	if origin == "http://localhost" ||
		strings.HasPrefix(origin, "http://localhost:") ||
		origin == "http://127.0.0.1" ||
		strings.HasPrefix(origin, "http://127.0.0.1:") {
		return true
	}
	// LAN access: parse the origin as a URL and validate the host is a
	// private IPv4 address.  This correctly rejects prefix-confusion
	// attacks (e.g. http://192.168.1.evil.com) that string-prefix
	// matching would accept.
	if u, err := url.Parse(origin); err == nil && u.Scheme == "http" {
		if ip := net.ParseIP(u.Hostname()); ip != nil && ip.To4() != nil {
			return ip.IsPrivate()
		}
	}
	// Tailscale Funnel — only allowed when TRUSTED_ORIGIN is explicitly set.
	// Otherwise, any Tailscale user can mint a .ts.net domain and issue
	// credentialed cross-origin requests against this server.
	// The README already warns about this; we now enforce it.
	return false
}

// requestSizeLimitMiddleware rejects request bodies larger than maxSize bytes.
// Prevents resource exhaustion from oversized payloads.
func requestSizeLimitMiddleware(next http.Handler) http.Handler {
	const maxSize = 1 << 20 // 1 MB
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost || r.Method == http.MethodPut || r.Method == http.MethodPatch {
			r.Body = http.MaxBytesReader(w, r.Body, maxSize)
		}
		next.ServeHTTP(w, r)
	})
}

// ── Heartbeat status ────────────────────────────────────────────────────

// heartbeatStatus returns a one-line status for periodic alerts.
func heartbeatStatus() string {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return fmt.Sprintf(
		"Freezer-app alive.\nUptime: %s\nMemory: %d MB\nGoroutines: %d",
		time.Since(startupTime).Round(time.Second),
		m.Alloc/1024/1024,
		runtime.NumGoroutine(),
	)
}

// ── systemd watchdog helpers ───────────────────────────────────────────

// startWatchdog sends systemd watchdog keep-alives every 15 seconds.
// Also sends READY=1 on startup so Type=notify works.
func startWatchdog(stop <-chan struct{}) {
	// Notify systemd that the service has started successfully
	notifyWatchdog("READY=1")

	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ticker.C:
			notifyWatchdog("WATCHDOG=1")
		case <-stop:
			return
		}
	}
}

// notifyWatchdog sends a status string to systemd via the notification socket.
// Does nothing if NOTIFY_SOCKET is not set (not running under systemd).
func notifyWatchdog(state string) {
	socketPath := os.Getenv("NOTIFY_SOCKET")
	if socketPath == "" {
		return // not running under systemd, silently skip
	}
	pid := os.Getpid()
	// Use a short timeout: during system shutdown, systemd-notify may block
	// because the notification socket has already been torn down. We never
	// want a watchdog notification to stall graceful shutdown (and prevent
	// the clean-stop marker from being written).
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "systemd-notify", state, "--pid", strconv.Itoa(pid))
	_ = cmd.Run() // best-effort; failures are non-fatal
}

// hashPasswordCmd reads a password from stdin, prints the bcrypt hash, and exits.
// Used for manual user seeding: ./freezer-server --hash-password
func hashPasswordCmd() {
	reader := bufio.NewReader(os.Stdin)
	fmt.Fprint(os.Stderr, "Password: ")
	password, err := reader.ReadString('\n')
	if err != nil && err != io.EOF {
		fmt.Fprintf(os.Stderr, "Error reading password: %v\n", err)
		os.Exit(1)
	}
	// Strip ONLY the line ending. TrimSpace used to also eat intentional
	// leading/trailing whitespace, so a password hashed at seed time
	// could never match the login form (which hashes exactly what it
	// receives).
	password = stripPasswordLineEnding(password)
	if password == "" {
		fmt.Fprintln(os.Stderr, "Password cannot be empty.")
		os.Exit(1)
	}

	hash, err := hashPassword(password)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Error hashing password: %v\n", err)
		os.Exit(1)
	}
	fmt.Println(hash)
}

// newHTTPServer builds the production server. Extracted from main() so the
// BaseContext wiring — the tarpit-bail-on-shutdown fix — is testable
// directly, instead of through a hand-built server that proves nothing
// about this code path.
func newHTTPServer(port string, handler http.Handler, shutdownCtx context.Context) *http.Server {
	return &http.Server{
		Addr:        ":" + port,
		Handler:     handler,
		ReadTimeout: 10 * time.Second,
		// The auth progressive-delay tiers sleep up to 60s inside the
		// handler before writing their response. net/http arms WriteTimeout
		// before the handler runs, so 30s expired mid-sleep and the
		// highest-tier auth responses were never delivered. 70s covers the
		// 60s delay tier plus headroom for bcrypt/DB work.
		WriteTimeout: 70 * time.Second,
		IdleTimeout:  60 * time.Second,
		// Pi Zero W has limited file descriptors; limit idle conns
		MaxHeaderBytes: 1 << 16, // 64KB
		// BaseContext roots every request context in the shutdown signal,
		// so in-flight tarpit connections bail on SIGTERM instead of
		// stretching Shutdown to its deadline.
		BaseContext: func(net.Listener) context.Context { return shutdownCtx },
	}
}

// stripPasswordLineEnding removes the trailing newline (and optional CR)
// without trimming any other whitespace — hash-time and login-time must
// treat a password byte-for-byte identically.
func stripPasswordLineEnding(s string) string {
	s = strings.TrimSuffix(s, "\n")
	s = strings.TrimSuffix(s, "\r")
	return s
}
