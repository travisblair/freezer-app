package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// ── Notifications ─────────────────────────────────────────────────────

// notificationTimeExpr normalizes a stored timestamp to UTC at millisecond
// precision. created_at is persisted as offset-preserving TEXT: legacy rows
// carry the server's local offset (e.g. "-05:00"), while the frontend sends
// UTC ("Z") RFC3339 timestamps, and SQLite compares TEXT lexicographically.
// Raw comparison excluded local-time rows for a window equal to the server's
// UTC offset (F2 blind window). strftime converts both forms to UTC, so the
// filter/order is correct for legacy local-time rows and new UTC rows alike.
const notificationTimeExpr = "strftime('%Y-%m-%d %H:%M:%f', created_at)"

// notificationParamTimeExpr is the same normalization applied to a bound
// parameter. The caller formats the parsed timestamp as a bare UTC string
// (no zone suffix) so strftime reads it as UTC and we do not depend on how
// the driver stringifies a time.Time bound parameter.
const notificationParamTimeExpr = "strftime('%Y-%m-%d %H:%M:%f', ?)"

func handleNotifications(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		limit := 50
		if l := r.URL.Query().Get("limit"); l != "" {
			if n, err := strconv.Atoi(l); err == nil && n > 0 && n <= 100 {
				limit = n
			}
		}

		var logs []AuditLog
		tx := db.Order(notificationTimeExpr + " DESC").Limit(limit)

		if since := r.URL.Query().Get("since"); since != "" {
			if t, err := time.Parse(time.RFC3339, since); err == nil {
				tx = tx.Where(notificationTimeExpr+" > "+notificationParamTimeExpr,
					t.UTC().Format("2006-01-02 15:04:05.999999999"))
			}
		}

		if actions := r.URL.Query().Get("actions"); actions != "" {
			parts := strings.Split(actions, ",")
			if len(parts) > 20 {
				// Cap the IN-list size so a crafted query can't exceed
				// SQLite's variable limit (and silently 500 via the Find).
				errorJSON(w, http.StatusBadRequest, "too many actions — maximum 20")
				return
			}
			for i, a := range parts {
				parts[i] = strings.TrimSpace(a)
			}
			tx = tx.Where("action IN ?", parts)
		}

		if err := tx.Find(&logs).Error; err != nil {
			GetLogger().Error("notifications query failed: %v", err)
			errorJSON(w, http.StatusInternalServerError, "internal server error")
			return
		}
		writeJSON(w, http.StatusOK, logs)
	}
}

// ── Notification read state (per-user, server-side) ──────────────────

// handleGetNotificationLastRead serves GET /api/notifications/last_read —
// the session user's notification watermark as RFC3339, or null when they
// have never marked the feed read.
func handleGetNotificationLastRead(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		userID, _ := userFromContext(r)
		if userID == 0 {
			// requireAuth always populates the context; a missing user means
			// the route was mis-wired. Fail closed rather than reading a
			// shared zero-user watermark.
			errorJSON(w, http.StatusUnauthorized, "Unauthorized")
			return
		}

		var state NotificationReadState
		err := db.Where("user_id = ?", userID).First(&state).Error
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				writeJSON(w, http.StatusOK, map[string]any{"lastRead": nil})
				return
			}
			GetLogger().Error("notification last_read lookup failed for user %d: %v", userID, err)
			errorJSON(w, http.StatusInternalServerError, "internal server error")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"lastRead": state.LastReadAt.UTC().Format(time.RFC3339Nano)})
	}
}

// handlePutNotificationLastRead serves PUT /api/notifications/last_read.
// Upserts the session user's watermark with ON CONFLICT(user_id) DO UPDATE:
// one row per user, created or updated in a single statement (no
// SELECT-then-INSERT race into the unique user_id index).
func handlePutNotificationLastRead(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		userID, _ := userFromContext(r)
		if userID == 0 {
			errorJSON(w, http.StatusUnauthorized, "Unauthorized")
			return
		}

		var body struct {
			LastRead *string `json:"lastRead"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			errorJSON(w, http.StatusBadRequest, "invalid JSON")
			return
		}
		if body.LastRead == nil || strings.TrimSpace(*body.LastRead) == "" {
			errorJSON(w, http.StatusBadRequest, "lastRead is required")
			return
		}
		ts, err := time.Parse(time.RFC3339, strings.TrimSpace(*body.LastRead))
		if err != nil {
			errorJSON(w, http.StatusBadRequest, "lastRead must be an RFC3339 timestamp")
			return
		}
		ts = ts.UTC()

		// Deliberately not audited: this watermark is per-user UI state, and
		// an AuditLog row here would itself show up as an unread notification
		// in every user's feed.
		err = db.Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "user_id"}},
			DoUpdates: clause.Assignments(map[string]any{"last_read_at": ts}),
		}).Create(&NotificationReadState{UserID: userID, LastReadAt: ts}).Error
		if err != nil {
			GetLogger().Error("notification last_read upsert failed for user %d: %v", userID, err)
			errorJSON(w, http.StatusInternalServerError, "internal server error")
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}
