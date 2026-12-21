package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

// ── Log level constants ─────────────────────────────────────────────────

type logLevel int

const (
	levelDebug logLevel = iota
	levelInfo
	levelWarn
	levelError
)

var levelNames = map[logLevel]string{
	levelDebug: "DEBUG",
	levelInfo:  "INFO",
	levelWarn:  "WARN",
	levelError: "ERROR",
}

// ── AppLogger ───────────────────────────────────────────────────────────

// AppLogger wraps Go's log.Logger with levels and dual output (stderr + file).
type AppLogger struct {
	mu         sync.Mutex
	level      logLevel
	stdLogger  *log.Logger // stderr (journald)
	fileLogger *log.Logger // data/server.log
	file       *os.File
	logPath    string        // remembered so a failed open can be retried by rotateCheck
	done       chan struct{} // closed on shutdown to stop rotation goroutine
	closeOnce  sync.Once     // makes Close idempotent
	closed     bool          // set under mu by Close so rotateCheck cannot reopen after Close
}

var (
	appLogOnce sync.Once
	appLog     *AppLogger
)

// GetLogger returns the singleton AppLogger, initializing it on first call.
func GetLogger() *AppLogger {
	appLogOnce.Do(func() {
		appLog = newAppLogger()
	})
	return appLog
}

func newAppLogger() *AppLogger {
	al := &AppLogger{}

	// Parse log level from env
	switch os.Getenv("LOG_LEVEL") {
	case "debug":
		al.level = levelDebug
	case "warn":
		al.level = levelWarn
	case "error":
		al.level = levelError
	default:
		al.level = levelInfo
	}

	// Open log file (best-effort; failures are non-fatal)
	logFile := os.Getenv("LOG_FILE")
	if logFile == "" {
		// Default to /tmp to avoid SD card I/O pressure on Pi
		logFile = "/tmp/server.log"
	}
	// Ensure directory exists
	dir := filepath.Dir(logFile)
	os.MkdirAll(dir, 0755)

	al.logPath = logFile // rotateCheck retries the open on failure

	f, err := openLogFile(logFile)
	if err == nil {
		al.file = f
		al.fileLogger = log.New(f, "", 0)
	} else {
		// Logger not initialized yet — use bare log for this one message
		log.Printf("WARNING: Cannot open log file %s: %v (logging to stderr only)", logFile, err)
	}

	al.stdLogger = log.New(os.Stderr, "", 0)

	al.Info("Logger initialized (level=%s, file=%s)", levelNames[al.level], logFile)

	// Start periodic log rotation check (wrapped with panic recovery,
	// consistent with all other goroutines in main.go).
	al.done = make(chan struct{})
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("ERROR: Log rotate goroutine panicked: %v", r)
			}
		}()
		al.rotateCheck()
	}()

	return al
}

// ── Public logging methods (printf-style) ───────────────────────────────

func (l *AppLogger) Debug(format string, v ...interface{}) {
	if l.level <= levelDebug {
		l.write(levelDebug, "", format, v...)
	}
}

func (l *AppLogger) Info(format string, v ...interface{}) {
	if l.level <= levelInfo {
		l.write(levelInfo, "", format, v...)
	}
}

func (l *AppLogger) Warn(format string, v ...interface{}) {
	if l.level <= levelWarn {
		l.write(levelWarn, "", format, v...)
	}
}

func (l *AppLogger) Error(format string, v ...interface{}) {
	if l.level <= levelError {
		l.write(levelError, "", format, v...)
	}
}

// Fatal logs at error level, flushes the log, then exits. Last resort.
func (l *AppLogger) Fatal(format string, v ...interface{}) {
	l.write(levelError, "", format, v...)
	l.Close()
	os.Exit(1)
}

func (l *AppLogger) DebugReq(reqID, format string, v ...interface{}) {
	if l.level <= levelDebug {
		l.write(levelDebug, reqID, format, v...)
	}
}

func (l *AppLogger) InfoReq(reqID, format string, v ...interface{}) {
	if l.level <= levelInfo {
		l.write(levelInfo, reqID, format, v...)
	}
}

func (l *AppLogger) WarnReq(reqID, format string, v ...interface{}) {
	if l.level <= levelWarn {
		l.write(levelWarn, reqID, format, v...)
	}
}

func (l *AppLogger) ErrorReq(reqID, format string, v ...interface{}) {
	if l.level <= levelError {
		l.write(levelError, reqID, format, v...)
	}
}

// ── Raw message methods (for pre-formatted strings) ─────────────────────

func (l *AppLogger) InfoRaw(msg string) {
	if l.level <= levelInfo {
		l.writeRaw(levelInfo, "", msg)
	}
}

func (l *AppLogger) WarnRaw(msg string) {
	if l.level <= levelWarn {
		l.writeRaw(levelWarn, "", msg)
	}
}

func (l *AppLogger) ErrorRaw(msg string) {
	if l.level <= levelError {
		l.writeRaw(levelError, "", msg)
	}
}

func (l *AppLogger) InfoReqRaw(reqID, msg string) {
	if l.level <= levelInfo {
		l.writeRaw(levelInfo, reqID, msg)
	}
}

func (l *AppLogger) WarnReqRaw(reqID, msg string) {
	if l.level <= levelWarn {
		l.writeRaw(levelWarn, reqID, msg)
	}
}

func (l *AppLogger) ErrorReqRaw(reqID, msg string) {
	if l.level <= levelError {
		l.writeRaw(levelError, reqID, msg)
	}
}

// ── Internal formatting ─────────────────────────────────────────────────

func (l *AppLogger) write(level logLevel, reqID, format string, v ...interface{}) {
	l.mu.Lock()
	defer l.mu.Unlock()

	msg := fmt.Sprintf(format, v...)
	l.emitLocked(level, reqID, msg)
}

// writeRaw logs a pre-formatted message with no printf expansion.
func (l *AppLogger) writeRaw(level logLevel, reqID, msg string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.emitLocked(level, reqID, msg)
}

// emitLocked writes to both outputs. Caller must hold l.mu.
func (l *AppLogger) emitLocked(level logLevel, reqID, msg string) {
	timestamp := time.Now().Format("2006-01-02T15:04:05.000")
	prefix := fmt.Sprintf("[%s] [%s]", timestamp, levelNames[level])
	if reqID != "" {
		prefix += fmt.Sprintf(" [%s]", reqID)
	}
	line := prefix + " " + msg

	l.stdLogger.Println(line)
	if l.fileLogger != nil {
		l.fileLogger.Println(line)
	}
}

// ── Log rotation ────────────────────────────────────────────────────────

// openLogFile opens a log file owner-read/write only (0600) and refuses to
// follow symlinks. The default path is /tmp/server.log — a world-writable,
// predictable location: 0644 let other local users read request paths, IPs
// and user agents, and opening without O_NOFOLLOW allowed a local attacker
// to pre-create a symlink so the service appends log data to another file
// it can write. Chmod tightens files created by older versions with 0644.
func openLogFile(path string) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err := f.Chmod(0600); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

const (
	maxLogSize  = 10 * 1024 * 1024 // 10MB
	maxLogFiles = 3
)

// rotateCheck runs every 5 minutes and rotates the log file if it exceeds maxLogSize.
// Also retries a previously-failed log file open once per tick.
func (l *AppLogger) rotateCheck() {
	ticker := time.NewTicker(5 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-l.done:
			return
		case <-ticker.C:
		}
		if !l.rotateStep() {
			return
		}
	}
}

// rotateStep performs one rotation check. Returns false once Close has run so
// the ticker goroutine stops instead of reopening the log file.
func (l *AppLogger) rotateStep() bool {
	l.mu.Lock()
	defer l.mu.Unlock()

	// Close flips l.closed under this same mutex. Without this check a tick
	// already blocked on l.mu could acquire it AFTER Close returned, see
	// file == nil, reopen logPath, and leave a live fileLogger writing to a
	// file the caller believes is closed (fd leaked until process exit).
	if l.closed {
		return false
	}

	// If the file was never opened (initial open failure) or a rotation
	// reopen failed, retry once per tick — a transient SD-card error
	// must not kill file logging permanently. The old code left `file`
	// pointing at a CLOSED file after a failed reopen, so every later
	// tick hit Stat() → error → continue forever with zero retry.
	if l.file == nil {
		if l.logPath != "" {
			if f, err := openLogFile(l.logPath); err == nil {
				l.file = f
				l.fileLogger = log.New(f, "", 0)
				log.Printf("INFO: log file opened (after earlier failure)")
			} else {
				// File output is exactly what's broken — stderr is the
				// only remaining channel. Bare log.Printf (not l.Error,
				// which would deadlock on l.mu held above).
				log.Printf("ERROR: log file open failed (will retry next tick): %v", err)
			}
		}
		return true
	}
	info, err := l.file.Stat()
	if err != nil || info.Size() < maxLogSize {
		return true
	}
	// Rotate: close current, rename with .1/.2/.3, reopen
	logPath := l.file.Name()
	l.fileLogger = nil
	l.file.Close()
	l.file = nil // a failed reopen below must be retried, not hit a closed file

	// Shift old backups: server.log.2 → server.log.3, etc.
	for i := maxLogFiles - 1; i >= 1; i-- {
		old := fmt.Sprintf("%s.%d", logPath, i)
		new := fmt.Sprintf("%s.%d", logPath, i+1)
		if err := os.Rename(old, new); err != nil && !os.IsNotExist(err) {
			log.Printf("ERROR: log rotation rename %s -> %s failed: %v", old, new, err)
		}
	}
	if err := os.Rename(logPath, logPath+".1"); err != nil && !os.IsNotExist(err) {
		log.Printf("ERROR: log rotation rename %s -> %s.1 failed: %v", logPath, logPath, err)
	}

	if f, err := openLogFile(logPath); err == nil {
		l.file = f
		l.fileLogger = log.New(f, "", 0)
	} else {
		log.Printf("ERROR: log file reopen after rotation failed (will retry next tick): %v", err)
	}
	return true
}

// Close flushes and closes the log file. Stops the rotation goroutine.
// Idempotent: closeOnce guards the done-channel close.
func (l *AppLogger) Close() {
	l.mu.Lock()
	l.closed = true // blocks rotateStep from reopening the file after Close
	if l.file != nil {
		l.file.Close()
		l.file = nil
		l.fileLogger = nil
	}
	l.mu.Unlock()
	// Signal rotation goroutine to stop (outside lock to avoid deadlock)
	if l.done != nil {
		l.closeOnce.Do(func() { close(l.done) })
	}
}

// ── Request counter (for request IDs) ───────────────────────────────────

var (
	reqCount   uint64
	reqCountMu sync.Mutex
)

// nextReqID returns a short unique request identifier.
func nextReqID() string {
	reqCountMu.Lock()
	reqCount++
	n := reqCount
	reqCountMu.Unlock()
	return fmt.Sprintf("req-%d", n)
}

// RequestCount returns the total number of requests served since start.
func RequestCount() uint64 {
	reqCountMu.Lock()
	n := reqCount
	reqCountMu.Unlock()
	return n
}

// ── responseWriter wrapper ──────────────────────────────────────────────

// responseWriter wraps http.ResponseWriter to capture the status code.
type responseWriter struct {
	http.ResponseWriter
	statusCode  int
	wroteHeader bool
}

func (rw *responseWriter) WriteHeader(code int) {
	if !rw.wroteHeader {
		rw.statusCode = code
		rw.wroteHeader = true
	}
	rw.ResponseWriter.WriteHeader(code)
}

func (rw *responseWriter) Write(b []byte) (int, error) {
	if !rw.wroteHeader {
		rw.statusCode = http.StatusOK
		rw.wroteHeader = true
	}
	return rw.ResponseWriter.Write(b)
}

// Flush delegates to the underlying ResponseWriter if it supports
// http.Flusher (needed for streaming/chunked responses).
func (rw *responseWriter) Flush() {
	if flusher, ok := rw.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}

// Unwrap exposes the underlying ResponseWriter so http.ResponseController
// can reach it. The tarpit's SetWriteDeadline depends on this — without
// Unwrap, the deadline silently no-ops and tarpit responses die at the
// global WriteTimeout instead of running their full duration.
func (rw *responseWriter) Unwrap() http.ResponseWriter {
	return rw.ResponseWriter
}

// ── Request logging middleware ──────────────────────────────────────────

// requestLoggingMiddleware logs every HTTP request: method, path, status, duration, remote addr.
func requestLoggingMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		reqID := nextReqID()
		logger := GetLogger()

		// Set request ID in response header for client-side debugging
		w.Header().Set("X-Request-ID", reqID)

		// Wrap response writer to capture status code
		rw := &responseWriter{ResponseWriter: w, statusCode: http.StatusOK}

		// r.URL.Path is percent-decoded by net/http, so %0A/%0D/%1B arrive
		// as literal control characters; User-Agent is raw header text.
		// Escape them before logging or a request can forge extra log lines
		// / inject terminal sequences into journald and the log file.
		logger.DebugReq(reqID, "%s %s from %s (UA: %s)", r.Method, sanitizeLog(r.URL.Path), r.RemoteAddr, sanitizeLog(truncate(r.UserAgent(), 80)))

		next.ServeHTTP(rw, r)

		duration := time.Since(start)
		msg := fmt.Sprintf("%s %s → %d (%s)", r.Method, sanitizeLog(r.URL.Path), rw.statusCode, duration.Round(time.Microsecond))

		if rw.statusCode >= 500 {
			logger.ErrorReqRaw(reqID, msg)
		} else if rw.statusCode >= 400 {
			logger.WarnReqRaw(reqID, msg)
		} else {
			logger.InfoReqRaw(reqID, msg)
		}
	})
}

// sanitizeLog escapes C0 control bytes (0x00–0x1F) and DEL as \xNN so
// attacker-controlled request data (percent-decoded URL paths, raw
// User-Agent headers) cannot inject forged log lines or ANSI/terminal
// escape sequences into the log file or journald. Operates byte-wise:
// control bytes are ASCII and never appear inside a multibyte UTF-8
// sequence, so valid UTF-8 passes through untouched.
func sanitizeLog(s string) string {
	needsEscape := false
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			needsEscape = true
			break
		}
	}
	if !needsEscape {
		return s
	}
	const hexDigits = "0123456789ABCDEF"
	var b strings.Builder
	b.Grow(len(s) + 8)
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < 0x20 || c == 0x7f {
			b.WriteString(`\x`)
			b.WriteByte(hexDigits[c>>4])
			b.WriteByte(hexDigits[c&0x0f])
		} else {
			b.WriteByte(c)
		}
	}
	return b.String()
}

// truncate shortens s to at most maxLen runes, appending "..." when it
// cuts. Rune-aware so a multibyte character is never split into invalid
// UTF-8 (the old byte slice could cut mid-sequence and emit broken bytes).
func truncate(s string, maxLen int) string {
	if maxLen <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxLen {
		return s
	}
	if maxLen <= 3 {
		return string(runes[:maxLen])
	}
	return string(runes[:maxLen-3]) + "..."
}
