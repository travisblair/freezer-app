package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

// ── Notifications harness (isolated in-memory sqlite) ──────────────────
//
// handleNotifications is tested against its own fresh in-memory database
// so limit/filter tests are not polluted by the audit rows the package's
// shared test DB accumulates from other test files.

func newNotificationsDB(t *testing.T, migrate bool) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{
		Logger: logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open in-memory sqlite: %v", err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatalf("get sql.DB handle: %v", err)
	}
	// ":memory:" is per-connection; pin the pool to one connection so the
	// schema created by AutoMigrate is visible to the handler's query.
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { sqlDB.Close() })
	if migrate {
		if err := db.AutoMigrate(&AuditLog{}, &NotificationReadState{}); err != nil {
			t.Fatalf("migrate notifications tables: %v", err)
		}
	}
	return db
}

func seedNotifications(t *testing.T, db *gorm.DB, entries []AuditLog) []AuditLog {
	t.Helper()
	seeded := make([]AuditLog, len(entries))
	copy(seeded, entries)
	for i := range seeded {
		if seeded[i].UserID == 0 {
			seeded[i].UserID = 1
		}
		if seeded[i].UserName == "" {
			seeded[i].UserName = "tester"
		}
		if seeded[i].EntityType == "" {
			seeded[i].EntityType = "item"
		}
		if seeded[i].Details == "" {
			seeded[i].Details = "{}"
		}
		if err := db.Create(&seeded[i]).Error; err != nil {
			t.Fatalf("seed audit log %d (%s): %v", i, seeded[i].EntityName, err)
		}
	}
	return seeded
}

func notificationsRequest(t *testing.T, handler http.HandlerFunc, params url.Values) *httptest.ResponseRecorder {
	t.Helper()
	target := "/api/notifications"
	if len(params) > 0 {
		target += "?" + params.Encode()
	}
	req := httptest.NewRequest(http.MethodGet, target, nil)
	rec := httptest.NewRecorder()
	handler(rec, req)
	return rec
}

func decodeNotificationsLogs(t *testing.T, rec *httptest.ResponseRecorder) []AuditLog {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d (body=%s)", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
	var logs []AuditLog
	if err := json.Unmarshal(rec.Body.Bytes(), &logs); err != nil {
		t.Fatalf("decode notifications response: %v (body=%s)", err, rec.Body.String())
	}
	return logs
}

func notificationNames(logs []AuditLog) []string {
	names := make([]string, len(logs))
	for i, l := range logs {
		names[i] = l.EntityName
	}
	return names
}

func assertNotificationNames(t *testing.T, logs []AuditLog, want []string) {
	t.Helper()
	if len(logs) != len(want) {
		t.Fatalf("returned %d rows, want %d (names=%v)", len(logs), len(want), notificationNames(logs))
	}
	for i := range want {
		if logs[i].EntityName != want[i] {
			t.Fatalf("row %d = %q, want %q (all=%v)", i, logs[i].EntityName, want[i], notificationNames(logs))
		}
	}
}

// ── Query capture (via GORM callback) ──────────────────────────────────

type capturedNotificationQuery struct {
	SQL  string
	Vars []interface{}
}

type notificationQueryCapture struct {
	mu      sync.Mutex
	queries []capturedNotificationQuery
}

func captureNotificationQueries(t *testing.T, db *gorm.DB) *notificationQueryCapture {
	t.Helper()
	c := &notificationQueryCapture{}
	err := db.Callback().Query().After("gorm:query").Register("test:capture_notification_queries", func(tx *gorm.DB) {
		c.mu.Lock()
		defer c.mu.Unlock()
		vars := append([]interface{}(nil), tx.Statement.Vars...)
		c.queries = append(c.queries, capturedNotificationQuery{
			SQL:  tx.Statement.SQL.String(),
			Vars: vars,
		})
	})
	if err != nil {
		t.Fatalf("register query capture callback: %v", err)
	}
	return c
}

func (c *notificationQueryCapture) count() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.queries)
}

func (c *notificationQueryCapture) last(t *testing.T) capturedNotificationQuery {
	t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.queries) == 0 {
		t.Fatal("expected a captured query, got none")
	}
	return c.queries[len(c.queries)-1]
}

// ── Limit handling ─────────────────────────────────────────────────────

// TestNotificationsLimit pins the limit contract: default 50, valid values
// in 1..100 applied verbatim, and out-of-range/non-numeric values ignored
// (falling back to 50, not clamped). The seeded table holds 120 rows so the
// 50 vs 100 vs 120 distinction is observable in the response.
func TestNotificationsLimit(t *testing.T) {
	db := newNotificationsDB(t, true)
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	const total = 120
	entries := make([]AuditLog, total)
	for i := range entries {
		entries[i] = AuditLog{
			Action:     "create",
			EntityName: fmt.Sprintf("item-%03d", i),
			CreatedAt:  base.Add(time.Duration(i) * time.Hour),
		}
	}
	seedNotifications(t, db, entries)
	handler := handleNotifications(db)

	newestFirst := func(n int) []string {
		want := make([]string, n)
		for i := 0; i < n; i++ {
			want[i] = fmt.Sprintf("item-%03d", total-1-i)
		}
		return want
	}

	cases := []struct {
		name  string
		query string
		want  int
	}{
		{"default when absent", "", 50},
		{"empty value ignored", "limit=", 50},
		{"valid lower bound 1", "limit=1", 1},
		{"valid mid value", "limit=3", 3},
		{"valid upper bound 100", "limit=100", 100},
		{"over max 101 ignored", "limit=101", 50},
		{"over max 1000 ignored", "limit=1000", 50},
		{"zero ignored", "limit=0", 50},
		{"negative ignored", "limit=-1", 50},
		{"negative large ignored", "limit=-100", 50},
		{"non-numeric ignored", "limit=abc", 50},
		{"numeric prefix non-numeric ignored", "limit=12abc", 50},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			params := url.Values{}
			if tc.query != "" {
				key, value, _ := strings.Cut(tc.query, "=")
				params.Set(key, value)
			}
			rec := notificationsRequest(t, handler, params)
			logs := decodeNotificationsLogs(t, rec)
			assertNotificationNames(t, logs, newestFirst(tc.want))
		})
	}
}

// ── Since filter ───────────────────────────────────────────────────────

// TestNotificationsSinceFilter pins RFC3339 parsing and the strict
// created_at > t comparison: the row exactly at t must be excluded, rows
// older excluded, rows newer returned newest-first. Invalid since values
// are ignored (no filter, still 200).
func TestNotificationsSinceFilter(t *testing.T) {
	db := newNotificationsDB(t, true)
	base := time.Date(2026, 3, 1, 8, 0, 0, 0, time.UTC)
	entries := []AuditLog{
		{Action: "create", EntityName: "older", CreatedAt: base},
		{Action: "create", EntityName: "exact-boundary", CreatedAt: base.Add(1 * time.Hour)},
		{Action: "create", EntityName: "newer", CreatedAt: base.Add(2 * time.Hour)},
		{Action: "create", EntityName: "newest", CreatedAt: base.Add(3 * time.Hour)},
	}
	seedNotifications(t, db, entries)
	capture := captureNotificationQueries(t, db)
	handler := handleNotifications(db)

	since := base.Add(1 * time.Hour).Format(time.RFC3339)
	rec := notificationsRequest(t, handler, url.Values{"since": {since}})
	logs := decodeNotificationsLogs(t, rec)
	assertNotificationNames(t, logs, []string{"newest", "newer"})

	q := capture.last(t)
	if !strings.Contains(q.SQL, "created_at) > strftime") {
		t.Fatalf("valid since query missing strict normalized created_at > filter: %s", q.SQL)
	}

	all := []string{"newest", "newer", "exact-boundary", "older"}
	for _, invalid := range []string{"not-a-timestamp", "2026-03-01", "2026-03-01T09:00:00"} {
		t.Run("invalid "+invalid, func(t *testing.T) {
			rec := notificationsRequest(t, handler, url.Values{"since": {invalid}})
			logs := decodeNotificationsLogs(t, rec)
			assertNotificationNames(t, logs, all)
			q := capture.last(t)
			if strings.Contains(q.SQL, "created_at) > strftime") {
				t.Fatalf("invalid since %q must be ignored, but query filtered: %s", invalid, q.SQL)
			}
		})
	}
}

// TestNotificationsSinceFilterTimezoneOffset pins the F2 fix: stored
// created_at is offset-preserving TEXT (legacy local-time rows carry
// "-05:00"), while the frontend sends UTC "Z" timestamps. A raw TEXT
// comparison excluded local-time rows for a window equal to the server's
// UTC offset; the normalized comparison must include rows whose true
// instant is after `since` and exclude the exact boundary.
func TestNotificationsSinceFilterTimezoneOffset(t *testing.T) {
	db := newNotificationsDB(t, true)
	est := time.FixedZone("EST", -5*3600)
	// 19:52 UTC == 14:52 EST; this is the RFC3339 "Z" string the frontend sends.
	since := time.Date(2026, 12, 21, 19, 52, 0, 0, time.UTC)

	entries := []AuditLog{
		// 19:51 UTC — before the watermark, excluded.
		{Action: "create", EntityName: "local-older", CreatedAt: time.Date(2026, 12, 21, 14, 51, 0, 0, est)},
		// 19:52 UTC exactly — strict > must exclude it.
		{Action: "create", EntityName: "local-boundary", CreatedAt: time.Date(2026, 12, 21, 14, 52, 0, 0, est)},
		// 19:53 UTC — after the watermark; stored text "14:53...-05:00"
		// sorts BEFORE the UTC since text, which was the blind window.
		{Action: "create", EntityName: "local-newer", CreatedAt: time.Date(2026, 12, 21, 14, 53, 0, 0, est)},
		// 19:54 UTC — post-fix UTC row.
		{Action: "create", EntityName: "utc-newest", CreatedAt: time.Date(2026, 12, 21, 19, 54, 0, 0, time.UTC)},
	}
	seedNotifications(t, db, entries)

	// Guard the fixture: the legacy row must actually be stored with its
	// local offset, otherwise this test would prove nothing.
	var stored string
	if err := db.Raw("SELECT created_at FROM audit_logs WHERE entity_name = ?", "local-newer").Scan(&stored).Error; err != nil {
		t.Fatalf("read raw created_at: %v", err)
	}
	if !strings.Contains(stored, "-05:00") {
		t.Fatalf("fixture stored created_at = %q, expected local -05:00 offset text", stored)
	}

	handler := handleNotifications(db)
	rec := notificationsRequest(t, handler, url.Values{"since": {since.Format(time.RFC3339)}})
	logs := decodeNotificationsLogs(t, rec)
	assertNotificationNames(t, logs, []string{"utc-newest", "local-newer"})
}

// ── Actions filter ─────────────────────────────────────────────────────

// TestNotificationsActionsFilter pins comma splitting, whitespace trimming
// and IN-list semantics for the actions param.
func TestNotificationsActionsFilter(t *testing.T) {
	db := newNotificationsDB(t, true)
	base := time.Date(2026, 4, 1, 8, 0, 0, 0, time.UTC)
	entries := []AuditLog{
		{Action: "create", EntityName: "create-row", CreatedAt: base},
		{Action: "delete", EntityName: "delete-row", CreatedAt: base.Add(1 * time.Minute)},
		{Action: "move", EntityName: "move-row", CreatedAt: base.Add(2 * time.Minute)},
		{Action: "restock", EntityName: "restock-row", CreatedAt: base.Add(3 * time.Minute)},
	}
	seedNotifications(t, db, entries)
	capture := captureNotificationQueries(t, db)
	handler := handleNotifications(db)

	cases := []struct {
		name       string
		actionsVal string
		want       []string
	}{
		{"single action", "create", []string{"create-row"}},
		{"comma separated actions", "create,delete", []string{"delete-row", "create-row"}},
		{"trimmed whitespace around parts", " create , move ", []string{"move-row", "create-row"}},
		{"unknown action contributes nothing", "create,bogus", []string{"create-row"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := notificationsRequest(t, handler, url.Values{"actions": {tc.actionsVal}})
			logs := decodeNotificationsLogs(t, rec)
			assertNotificationNames(t, logs, tc.want)
			q := capture.last(t)
			if !strings.Contains(q.SQL, "action IN") {
				t.Fatalf("actions query missing IN-list filter: %s", q.SQL)
			}
		})
	}
}

// TestNotificationsActionsCap pins the 20-part limit: exactly 20 parts is
// accepted and queried; 21 parts returns 400 with the "too many actions"
// message and must not issue any DB query.
func TestNotificationsActionsCap(t *testing.T) {
	db := newNotificationsDB(t, true)
	base := time.Date(2026, 5, 1, 8, 0, 0, 0, time.UTC)
	const actionCount = 21
	actions := make([]string, actionCount)
	entries := make([]AuditLog, actionCount)
	for i := 0; i < actionCount; i++ {
		actions[i] = fmt.Sprintf("a%02d", i)
		entries[i] = AuditLog{
			Action:     actions[i],
			EntityName: fmt.Sprintf("row-%02d", i),
			CreatedAt:  base.Add(time.Duration(i) * time.Minute),
		}
	}
	seedNotifications(t, db, entries)
	capture := captureNotificationQueries(t, db)
	handler := handleNotifications(db)

	// 20 parts (the boundary) is allowed and runs the query.
	rec := notificationsRequest(t, handler, url.Values{"actions": {strings.Join(actions[:20], ",")}})
	logs := decodeNotificationsLogs(t, rec)
	want := make([]string, 20)
	for i := 0; i < 20; i++ {
		want[i] = fmt.Sprintf("row-%02d", 19-i)
	}
	assertNotificationNames(t, logs, want)
	if got := capture.count(); got != 1 {
		t.Fatalf("20-part actions request ran %d queries, want 1", got)
	}

	// 21 parts is rejected before any DB query.
	rec = notificationsRequest(t, handler, url.Values{"actions": {strings.Join(actions, ",")}})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("21 actions: expected 400, got %d (body=%s)", rec.Code, rec.Body.String())
	}
	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode 400 body: %v (body=%s)", err, rec.Body.String())
	}
	if len(body) != 1 || !strings.Contains(body["error"], "too many actions") {
		t.Fatalf("21 actions body = %v, want error containing %q", body, "too many actions")
	}
	if got := capture.count(); got != 1 {
		t.Fatalf("21-part actions request must not query the DB: query count went 1 -> %d", got)
	}
}

// ── Find error path ────────────────────────────────────────────────────

// TestNotificationsFindError pins the 500 wire contract when the audit
// query fails (here: audit_logs table does not exist).
func TestNotificationsFindError(t *testing.T) {
	db := newNotificationsDB(t, false) // deliberately no audit_logs table
	handler := handleNotifications(db)

	rec := notificationsRequest(t, handler, nil)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500, got %d (body=%s)", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
	var body map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode 500 body: %v (body=%s)", err, rec.Body.String())
	}
	if len(body) != 1 || body["error"] != "internal server error" {
		t.Fatalf("500 body = %v, want {\"error\":\"internal server error\"}", body)
	}
}

// ── Notification read state (server-side, per-user) ────────────────────

func lastReadRequest(t *testing.T, handler http.HandlerFunc, method, body string, userID uint) *httptest.ResponseRecorder {
	t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, "/api/notifications/last_read", rd)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if userID != 0 {
		req = req.WithContext(context.WithValue(req.Context(), userContextKey, AuthUser{UserID: userID, Name: "tester"}))
	}
	rec := httptest.NewRecorder()
	handler(rec, req)
	return rec
}

// decodeLastRead asserts the 200 JSON contract and returns nil for an
// explicit JSON null (a missing key fails the test — the frontend relies
// on lastRead always being present).
func decodeLastRead(t *testing.T, rec *httptest.ResponseRecorder) *string {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d (body=%s)", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode lastRead response: %v (body=%s)", err, rec.Body.String())
	}
	raw, ok := body["lastRead"]
	if !ok {
		t.Fatalf("response missing lastRead key (body=%s)", rec.Body.String())
	}
	if string(raw) == "null" {
		return nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatalf("lastRead is neither string nor null: %s (%v)", raw, err)
	}
	return &s
}

func putLastRead(t *testing.T, handler http.HandlerFunc, userID uint, value string) *httptest.ResponseRecorder {
	t.Helper()
	payload, err := json.Marshal(map[string]string{"lastRead": value})
	if err != nil {
		t.Fatalf("marshal lastRead body: %v", err)
	}
	return lastReadRequest(t, handler, http.MethodPut, string(payload), userID)
}

func TestNotificationLastReadUnsetReturnsNull(t *testing.T) {
	db := newNotificationsDB(t, true)
	get := handleGetNotificationLastRead(db)

	rec := lastReadRequest(t, get, http.MethodGet, "", 1)
	if got := decodeLastRead(t, rec); got != nil {
		t.Fatalf("unset lastRead = %q, want null", *got)
	}
	if !strings.Contains(rec.Body.String(), `"lastRead":null`) {
		t.Fatalf("body = %s, want explicit {\"lastRead\":null}", rec.Body.String())
	}
}

func TestNotificationLastReadPutStoresAndGetReturns(t *testing.T) {
	db := newNotificationsDB(t, true)
	get := handleGetNotificationLastRead(db)
	put := handlePutNotificationLastRead(db)

	const watermark = "2026-12-21T19:52:00.123Z"
	rec := putLastRead(t, put, 1, watermark)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PUT expected 204, got %d (body=%s)", rec.Code, rec.Body.String())
	}
	if rec.Body.Len() != 0 {
		t.Fatalf("204 response must have empty body, got %q", rec.Body.String())
	}

	got := decodeLastRead(t, lastReadRequest(t, get, http.MethodGet, "", 1))
	if got == nil {
		t.Fatal("GET after PUT returned null, want stored watermark")
	}
	wantTime, err := time.Parse(time.RFC3339, watermark)
	if err != nil {
		t.Fatalf("parse fixture: %v", err)
	}
	gotTime, err := time.Parse(time.RFC3339, *got)
	if err != nil {
		t.Fatalf("GET lastRead %q is not RFC3339: %v", *got, err)
	}
	if !gotTime.Equal(wantTime) {
		t.Fatalf("GET lastRead = %q (%v), want instant %v", *got, gotTime, wantTime)
	}

	// Non-UTC input must be stored/returned normalized to UTC.
	rec = putLastRead(t, put, 1, "2026-12-21T14:52:00-05:00")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("PUT expected 204, got %d (body=%s)", rec.Code, rec.Body.String())
	}
	got = decodeLastRead(t, lastReadRequest(t, get, http.MethodGet, "", 1))
	if got == nil || *got != "2026-12-21T19:52:00Z" {
		t.Fatalf("GET lastRead = %v, want 2026-12-21T19:52:00Z (UTC-normalized)", got)
	}
}

func TestNotificationLastReadIsPerUser(t *testing.T) {
	db := newNotificationsDB(t, true)
	get := handleGetNotificationLastRead(db)
	put := handlePutNotificationLastRead(db)

	if got := decodeLastRead(t, lastReadRequest(t, get, http.MethodGet, "", 1)); got != nil {
		t.Fatalf("user 1 unset = %q, want null", *got)
	}
	if got := decodeLastRead(t, lastReadRequest(t, get, http.MethodGet, "", 2)); got != nil {
		t.Fatalf("user 2 unset = %q, want null", *got)
	}

	if rec := putLastRead(t, put, 1, "2026-12-21T19:52:00Z"); rec.Code != http.StatusNoContent {
		t.Fatalf("user 1 PUT expected 204, got %d (body=%s)", rec.Code, rec.Body.String())
	}
	if rec := putLastRead(t, put, 2, "2026-12-22T08:00:00Z"); rec.Code != http.StatusNoContent {
		t.Fatalf("user 2 PUT expected 204, got %d (body=%s)", rec.Code, rec.Body.String())
	}

	got1 := decodeLastRead(t, lastReadRequest(t, get, http.MethodGet, "", 1))
	if got1 == nil || *got1 != "2026-12-21T19:52:00Z" {
		t.Fatalf("user 1 lastRead = %v, want 2026-12-21T19:52:00Z", got1)
	}
	got2 := decodeLastRead(t, lastReadRequest(t, get, http.MethodGet, "", 2))
	if got2 == nil || *got2 != "2026-12-22T08:00:00Z" {
		t.Fatalf("user 2 lastRead = %v, want 2026-12-22T08:00:00Z", got2)
	}
	if got3 := decodeLastRead(t, lastReadRequest(t, get, http.MethodGet, "", 3)); got3 != nil {
		t.Fatalf("user 3 lastRead = %q, want null (must not inherit other users' state)", *got3)
	}

	var count int64
	if err := db.Model(&NotificationReadState{}).Count(&count).Error; err != nil {
		t.Fatalf("count read states: %v", err)
	}
	if count != 2 {
		t.Fatalf("read state rows = %d, want 2 (one per user that wrote)", count)
	}
}

func TestNotificationLastReadPutUpserts(t *testing.T) {
	db := newNotificationsDB(t, true)
	get := handleGetNotificationLastRead(db)
	put := handlePutNotificationLastRead(db)

	const first = "2026-12-21T19:52:00Z"
	const second = "2026-12-21T20:00:00Z"
	for _, v := range []string{first, second} {
		if rec := putLastRead(t, put, 7, v); rec.Code != http.StatusNoContent {
			t.Fatalf("PUT %s expected 204, got %d (body=%s)", v, rec.Code, rec.Body.String())
		}
	}

	got := decodeLastRead(t, lastReadRequest(t, get, http.MethodGet, "", 7))
	if got == nil || *got != second {
		t.Fatalf("GET after update = %v, want %s", got, second)
	}
	var count int64
	if err := db.Model(&NotificationReadState{}).Where("user_id = ?", 7).Count(&count).Error; err != nil {
		t.Fatalf("count read states: %v", err)
	}
	if count != 1 {
		t.Fatalf("user 7 read state rows = %d, want 1 (upsert, not insert)", count)
	}
}

// TestNotificationLastReadConcurrentUpsertSingleRow drives concurrent PUTs
// through the ON CONFLICT upsert: without it, two writers could race a
// SELECT-then-INSERT into the unique user_id index and one would fail.
func TestNotificationLastReadConcurrentUpsertSingleRow(t *testing.T) {
	db := newNotificationsDB(t, true)
	put := handlePutNotificationLastRead(db)

	const writers = 8
	var wg sync.WaitGroup
	codes := make(chan int, writers)
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			rec := httptest.NewRecorder()
			body := fmt.Sprintf(`{"lastRead":"2026-12-21T19:52:%02dZ"}`, i)
			req := httptest.NewRequest(http.MethodPut, "/api/notifications/last_read", strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			req = req.WithContext(context.WithValue(req.Context(), userContextKey, AuthUser{UserID: 3, Name: "tester"}))
			put(rec, req)
			codes <- rec.Code
		}(i)
	}
	wg.Wait()
	close(codes)
	for code := range codes {
		if code != http.StatusNoContent {
			t.Fatalf("concurrent PUT status = %d, want 204", code)
		}
	}

	var count int64
	if err := db.Model(&NotificationReadState{}).Where("user_id = ?", 3).Count(&count).Error; err != nil {
		t.Fatalf("count read states: %v", err)
	}
	if count != 1 {
		t.Fatalf("concurrent upserts left %d rows for user 3, want 1", count)
	}
}

func TestNotificationLastReadPutRejectsMalformed(t *testing.T) {
	db := newNotificationsDB(t, true)
	get := handleGetNotificationLastRead(db)
	put := handlePutNotificationLastRead(db)

	malformed := []string{
		`{`,
		`{}`,
		`{"lastRead":null}`,
		`{"lastRead":""}`,
		`{"lastRead":"   "}`,
		`{"lastRead":"not-a-timestamp"}`,
		`{"lastRead":"2026-12-21"}`,
		`{"lastRead":"2026-12-21T19:52:00"}`,
		`{"lastRead":"2026-13-01T00:00:00Z"}`,
		`{"lastRead":12345}`,
	}
	for i, body := range malformed {
		userID := uint(100 + i)
		t.Run(body, func(t *testing.T) {
			rec := lastReadRequest(t, put, http.MethodPut, body, userID)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d (body=%s)", rec.Code, rec.Body.String())
			}
			var errBody map[string]string
			if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
				t.Fatalf("decode 400 body: %v (body=%s)", err, rec.Body.String())
			}
			if errBody["error"] == "" {
				t.Fatalf("400 body missing error message: %s", rec.Body.String())
			}
			if got := decodeLastRead(t, lastReadRequest(t, get, http.MethodGet, "", userID)); got != nil {
				t.Fatalf("malformed PUT persisted state %q", *got)
			}
		})
	}
}

func TestNotificationLastReadRequiresUser(t *testing.T) {
	db := newNotificationsDB(t, true)
	get := handleGetNotificationLastRead(db)
	put := handlePutNotificationLastRead(db)

	if rec := lastReadRequest(t, get, http.MethodGet, "", 0); rec.Code != http.StatusUnauthorized {
		t.Fatalf("GET without user expected 401, got %d (body=%s)", rec.Code, rec.Body.String())
	}
	if rec := lastReadRequest(t, put, http.MethodPut, `{"lastRead":"2026-12-21T19:52:00Z"}`, 0); rec.Code != http.StatusUnauthorized {
		t.Fatalf("PUT without user expected 401, got %d (body=%s)", rec.Code, rec.Body.String())
	}
	var count int64
	if err := db.Model(&NotificationReadState{}).Count(&count).Error; err != nil {
		t.Fatalf("count read states: %v", err)
	}
	if count != 0 {
		t.Fatalf("unauthenticated requests wrote %d read-state rows, want 0", count)
	}
}

// TestNotificationReadStateAutoMigrated pins the db.go AutoMigrate entry:
// OpenDB must create the notification_read_states table on boot.
func TestNotificationReadStateAutoMigrated(t *testing.T) {
	db := OpenDB()
	if !db.Migrator().HasTable(&NotificationReadState{}) {
		t.Fatal("notification_read_states table missing after OpenDB AutoMigrate")
	}
}
