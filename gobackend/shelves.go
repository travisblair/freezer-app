package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"

	"gorm.io/gorm"
)

// Sentinel errors for transaction failure classification inside the shelf
// handlers (never classify by matching error text).
var (
	errNoDefaultShelf     = errors.New("no default shelf found for this list")
	errDeleteDefaultShelf = errors.New("cannot delete the default shelf")
	errInvalidShelfOrder  = errors.New("invalid shelf order")
)

// ── Shelf CRUD ──────────────────────────────────────────────────────────

func handleListShelves(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		listIDStr := r.URL.Query().Get("listId")
		var tx *gorm.DB
		if listIDStr != "" {
			parsed, err := strconv.ParseUint(listIDStr, 10, 64)
			if err != nil {
				// A malformed listId used to be silently ignored, returning
				// shelves for EVERY list — fail loudly instead.
				errorJSON(w, http.StatusBadRequest, "invalid listId")
				return
			}
			// Position is the user's arrangement; id breaks ties for rows
			// that have not been ordered yet (position 0).
			tx = db.Where("list_id = ?", parsed).Order("position ASC, id ASC")
		} else {
			// With no list filter, list_id must lead the sort — otherwise
			// shelves from different lists interleave by position.
			tx = db.Order("list_id ASC, position ASC, id ASC")
		}
		var shelves []Shelf
		if err := tx.Find(&shelves).Error; err != nil {
			GetLogger().Error("listShelves query failed: %v", err)
			errorJSON(w, http.StatusInternalServerError, "internal server error")
			return
		}
		writeJSON(w, http.StatusOK, shelves)
	}
}

func handleCreateShelf(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Name   string `json:"name"`
			ListID uint   `json:"listId"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			errorJSON(w, http.StatusBadRequest, "invalid JSON")
			return
		}
		name, ok := validName(body.Name)
		if !ok {
			errorJSON(w, http.StatusBadRequest, "name is required (≤ 100 chars)")
			return
		}
		listID := body.ListID
		if listID == 0 {
			listID = 1
		}
		// Validate the list exists and create the shelf in ONE transaction:
		// a concurrent DELETE /api/lists/{id} between check and write used
		// to create shelves on a list that no longer existed.
		var list List
		shelf := Shelf{Name: name, ListID: listID}
		err := db.Transaction(func(tx *gorm.DB) error {
			if err := tx.First(&list, listID).Error; err != nil {
				return err
			}
			// Append: new shelves go to the end of the list's current
			// order. Computed inside the transaction so two concurrent
			// creates can't share a position.
			var maxPos int
			if err := tx.Raw("SELECT COALESCE(MAX(position), 0) FROM shelves WHERE list_id = ?", listID).Scan(&maxPos).Error; err != nil {
				return err
			}
			shelf.Position = maxPos + 1
			if err := tx.Create(&shelf).Error; err != nil {
				return err
			}
			// ShelfAudit commits or rolls back WITH the shelf: a crash or
			// failed insert must not leave a shelf with no audit trail
			// (delete already writes its ShelfAudit inside its tx).
			return tx.Create(&ShelfAudit{ShelfID: shelf.ID, ListID: &shelf.ListID, Name: name, Action: "created"}).Error
		})
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				errorJSON(w, http.StatusBadRequest, "list does not exist")
				return
			}
			GetLogger().Error("createShelf transaction failed: %v", err)
			errorJSON(w, http.StatusInternalServerError, "failed to create shelf")
			return
		}
		logAudit(db, r, "shelf_create", "shelf", shelf.ID, name, auditDetails(map[string]any{"list_id": listID}))
		writeJSON(w, http.StatusCreated, shelf)
	}
}

func handleUpdateShelf(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		idStr := r.PathValue("id")
		id, err := strconv.ParseUint(idStr, 10, 64)
		if err != nil {
			errorJSON(w, http.StatusBadRequest, "invalid id")
			return
		}

		var shelf Shelf
		if err := db.First(&shelf, id).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				errorJSON(w, http.StatusNotFound, "shelf not found")
			} else {
				GetLogger().Error("updateShelf lookup failed for %d: %v", id, err)
				errorJSON(w, http.StatusInternalServerError, "internal server error")
			}
			return
		}

		var body struct {
			Name *string `json:"name"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			errorJSON(w, http.StatusBadRequest, "invalid JSON")
			return
		}
		if body.Name == nil {
			errorJSON(w, http.StatusBadRequest, "no valid fields to update")
			return
		}
		name, ok := validName(*body.Name)
		if !ok {
			errorJSON(w, http.StatusBadRequest, "name must be non-empty (≤ 100 chars)")
			return
		}

		// Rename and audit in ONE transaction: a failed audit insert must
		// roll back the rename so every shelf mutation carries its audit
		// row (same invariant as create/delete). RowsAffected catches a
		// concurrent delete between the lookup above and this UPDATE —
		// otherwise a no-op update would return 200 plus a bogus audit.
		err = db.Transaction(func(tx *gorm.DB) error {
			result := tx.Model(&shelf).Update("name", name)
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected == 0 {
				return gorm.ErrRecordNotFound
			}
			return tx.Create(&ShelfAudit{ShelfID: shelf.ID, ListID: &shelf.ListID, Name: name, Action: "renamed"}).Error
		})
		if err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				errorJSON(w, http.StatusNotFound, "shelf not found")
				return
			}
			GetLogger().Error("updateShelf failed for shelf %d: %v", shelf.ID, err)
			errorJSON(w, http.StatusInternalServerError, "failed to update shelf")
			return
		}
		shelf.Name = name
		logAudit(db, r, "shelf_update", "shelf", shelf.ID, name, "")
		writeJSON(w, http.StatusOK, shelf)
	}
}

func handleDeleteShelf(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		idStr := r.PathValue("id")
		id, err := strconv.ParseUint(idStr, 10, 64)
		if err != nil {
			errorJSON(w, http.StatusBadRequest, "invalid id")
			return
		}

		var shelf Shelf
		if err := db.First(&shelf, id).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				errorJSON(w, http.StatusNotFound, "shelf not found")
			} else {
				GetLogger().Error("deleteShelf lookup failed for %d: %v", id, err)
				errorJSON(w, http.StatusInternalServerError, "internal server error")
			}
			return
		}

		// Find the default shelf for this shelf's list for merge target.
		// This is the first shelf the user sees (lowest position) in the
		// same list. Pre-check outside the transaction so deleting the
		// default shelf is rejected before any writes; the transaction
		// re-resolves it below because a concurrent reorder can change it.
		var currentDefault Shelf
		if err := db.Where("list_id = ?", shelf.ListID).Order("position ASC, id ASC").First(&currentDefault).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				// Shouldn't happen — every list has at least one shelf.
				GetLogger().Error("deleteShelf: no default shelf found for shelf %d (list %d)", shelf.ID, shelf.ListID)
				errorJSON(w, http.StatusInternalServerError, "no default shelf found for this list")
			} else {
				GetLogger().Error("deleteShelf default shelf lookup failed for shelf %d (list %d): %v", shelf.ID, shelf.ListID, err)
				errorJSON(w, http.StatusInternalServerError, "internal server error")
			}
			return
		}

		// Don't allow deleting the default shelf if it's the anchor for its list.
		if uint(id) == currentDefault.ID {
			errorJSON(w, http.StatusBadRequest, "cannot delete the default shelf")
			return
		}

		// Move all items on this shelf to the list's default shelf, merging counts.
		// Run in a transaction so a crash mid-way doesn't leave orphaned rows.
		if err := db.Transaction(func(tx *gorm.DB) error {
			// Re-resolve the merge target INSIDE the transaction: a reorder
			// committing between the pre-check above and BEGIN changes which
			// shelf is first, and moving rows onto the stale target (which
			// may since have been deleted) would leave ItemShelf rows
			// pointing at a nonexistent shelf_id (no FK on shelf_id).
			var defaultShelf Shelf
			if err := tx.Where("list_id = ?", shelf.ListID).Order("position ASC, id ASC").First(&defaultShelf).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return errNoDefaultShelf
				}
				return err
			}
			// A concurrent reorder can also make the shelf being deleted
			// the default; merging it into itself would double its counts.
			if defaultShelf.ID == shelf.ID {
				return errDeleteDefaultShelf
			}

			var itemShelves []ItemShelf
			if err := tx.Where("shelf_id = ?", id).Find(&itemShelves).Error; err != nil {
				return err
			}

			for _, is := range itemShelves {
				var existing ItemShelf
				lookupErr := tx.Where("item_id = ? AND shelf_id = ?", is.ItemID, defaultShelf.ID).First(&existing).Error
				switch {
				case lookupErr == nil:
					// Already on default shelf — merge counts, bounded by the
					// same 9999 ceiling as every other count increase. A
					// ceiling failure rolls back the whole delete.
					result := tx.Model(&ItemShelf{}).
						Where("id = ? AND count + ? <= ?", existing.ID, is.Count, maxQuantity).
						Update("count", gorm.Expr("count + ?", is.Count))
					if result.Error != nil {
						return result.Error
					}
					if result.RowsAffected == 0 {
						return ErrCountCeiling
					}
					if err := tx.Delete(&is).Error; err != nil {
						return err
					}
				case errors.Is(lookupErr, gorm.ErrRecordNotFound):
					// Move to default shelf
					if err := tx.Model(&is).Update("shelf_id", defaultShelf.ID).Error; err != nil {
						return err
					}
				default:
					// Any other error is a real failure, not "row absent";
					// propagating it aborts the tx instead of guessing.
					return lookupErr
				}
			}
			deleteResult := tx.Delete(&shelf)
			if deleteResult.Error != nil {
				return deleteResult.Error
			}
			if deleteResult.RowsAffected == 0 {
				// A concurrent delete already removed the shelf; report 404
				// and don't write a second ShelfAudit "deleted" row.
				return gorm.ErrRecordNotFound
			}
			return tx.Create(&ShelfAudit{ShelfID: shelf.ID, ListID: &shelf.ListID, Name: shelf.Name, Action: "deleted"}).Error
		}); err != nil {
			switch {
			case errors.Is(err, errNoDefaultShelf):
				GetLogger().Error("deleteShelf: no default shelf found for shelf %d (list %d)", shelf.ID, shelf.ListID)
				errorJSON(w, http.StatusInternalServerError, "no default shelf found for this list")
			case errors.Is(err, errDeleteDefaultShelf):
				errorJSON(w, http.StatusBadRequest, "cannot delete the default shelf")
			case errors.Is(err, ErrCountCeiling):
				errorJSON(w, http.StatusBadRequest, msgCountRange)
			case errors.Is(err, gorm.ErrRecordNotFound):
				errorJSON(w, http.StatusNotFound, "shelf not found")
			default:
				GetLogger().Error("delete shelf transaction failed: %v", err)
				writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
			}
			return
		}
		logAudit(db, r, "shelf_delete", "shelf", shelf.ID, shelf.Name, "")
		writeJSON(w, http.StatusOK, map[string]bool{"deleted": true})
	}
}

// ── Reorder shelves ─────────────────────────────────────────────────────

// handleReorderShelves applies a complete shelf order for one list. The
// client sends every shelf in the list in the order the user wants to see
// them. Deliberately NOT audited (neither ShelfAudit nor logAudit): the
// arrangement is cosmetic and belongs to the user, so recording it would
// only flood the notification feed.
func handleReorderShelves(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ListID   uint   `json:"listId"`
			ShelfIDs []uint `json:"shelfIds"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			errorJSON(w, http.StatusBadRequest, "invalid JSON")
			return
		}

		// Every rejection shares one message: the client only has to know
		// its view of the list was stale, then re-fetch and retry.
		invalid := func() {
			errorJSON(w, http.StatusBadRequest, "invalid shelf order")
		}
		if body.ListID == 0 || len(body.ShelfIDs) == 0 {
			invalid()
			return
		}

		var list List
		if err := db.First(&list, body.ListID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				invalid()
			} else {
				GetLogger().Error("reorderShelves list lookup failed for %d: %v", body.ListID, err)
				errorJSON(w, http.StatusInternalServerError, "internal server error")
			}
			return
		}

		// One transaction: validate the permutation AND apply it atomically.
		// The pluck + membership check must share the transaction with the
		// updates — validating on db before BEGIN lets a concurrent shelf
		// create/delete between validation and tx make the guard stale
		// (deleted ids update 0 rows; a new shelf is silently omitted).
		// All-or-nothing also means a failure halfway can never leave two
		// shelves sharing a position. Positions are 1-based: 0 is the
		// boot-backfill sentinel ("never ordered"), and assigning it here
		// would let the next boot overwrite the first shelf.
		if err := db.Transaction(func(tx *gorm.DB) error {
			var listShelfIDs []uint
			if err := tx.Model(&Shelf{}).Where("list_id = ?", body.ListID).Pluck("id", &listShelfIDs).Error; err != nil {
				return err
			}
			// The payload must be a permutation of the list's shelves. A stale
			// client (or a shelf created in another tab) would otherwise leave
			// rows at colliding positions.
			if len(listShelfIDs) != len(body.ShelfIDs) {
				return errInvalidShelfOrder
			}
			belongs := make(map[uint]bool, len(listShelfIDs))
			for _, id := range listShelfIDs {
				belongs[id] = true
			}
			seen := make(map[uint]bool, len(body.ShelfIDs))
			for _, id := range body.ShelfIDs {
				if !belongs[id] || seen[id] {
					return errInvalidShelfOrder
				}
				seen[id] = true
			}
			for i, id := range body.ShelfIDs {
				result := tx.Model(&Shelf{}).Where("id = ?", id).Update("position", i+1)
				if result.Error != nil {
					return result.Error
				}
				if result.RowsAffected == 0 {
					// Shelf vanished since the pluck (a stale set); treat
					// like any other stale order so the client re-fetches.
					return errInvalidShelfOrder
				}
			}
			return nil
		}); err != nil {
			if errors.Is(err, errInvalidShelfOrder) {
				invalid()
				return
			}
			GetLogger().Error("reorderShelves transaction failed for list %d: %v", body.ListID, err)
			errorJSON(w, http.StatusInternalServerError, "failed to reorder shelves")
			return
		}

		var shelves []Shelf
		if err := db.Where("list_id = ?", body.ListID).Order("position ASC, id ASC").Find(&shelves).Error; err != nil {
			GetLogger().Error("reorderShelves re-fetch failed for list %d: %v", body.ListID, err)
			errorJSON(w, http.StatusInternalServerError, "internal server error")
			return
		}
		writeJSON(w, http.StatusOK, shelves)
	}
}

// ── Set shelf count ─────────────────────────────────────────────────────

func handleSetShelfCount(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		idStr := r.PathValue("id")
		id, err := strconv.ParseUint(idStr, 10, 64)
		if err != nil {
			errorJSON(w, http.StatusBadRequest, "invalid id")
			return
		}

		var body struct {
			Count *int `json:"count"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			errorJSON(w, http.StatusBadRequest, "invalid JSON")
			return
		}
		if body.Count == nil {
			errorJSON(w, http.StatusBadRequest, "count is required")
			return
		}
		if !validCount(*body.Count) {
			errorJSON(w, http.StatusBadRequest, msgCountRange)
			return
		}

		var is ItemShelf
		txErr := db.Transaction(func(tx *gorm.DB) error {
			if err := tx.First(&is, id).Error; err != nil {
				return err
			}
			if err := tx.Model(&is).Update("count", *body.Count).Error; err != nil {
				return err
			}
			// Remember this shelf for out-of-stock restocks — set before the
			// count==0 branch below, which may DELETE the row; the memory
			// must survive it.
			if err := tx.Model(&Item{}).Where("id = ?", is.ItemID).Update("last_shelf_id", is.ShelfID).Error; err != nil {
				return err
			}
			if *body.Count == 0 {
				// Re-read count to avoid race: if another request incremented
				// it concurrently, the row won't be zero and we skip delete.
				if err := tx.Select("count").First(&is, is.ID).Error; err != nil {
					return err
				}
				if is.Count == 0 {
					return tx.Delete(&is).Error
				}
			}
			return nil
		})
		if txErr != nil {
			if errors.Is(txErr, gorm.ErrRecordNotFound) {
				errorJSON(w, http.StatusNotFound, "item-shelf not found")
			} else {
				GetLogger().Error("setShelfCount transaction failed for itemShelf %d: %v", id, txErr)
				errorJSON(w, http.StatusInternalServerError, "failed to update shelf count")
			}
			return
		}
		entityName := fmt.Sprintf("item %d", is.ItemID)
		var item Item
		if err := db.First(&item, is.ItemID).Error; err != nil {
			GetLogger().Error("set_count audit: item %d name lookup failed: %v", is.ItemID, err)
		} else {
			entityName = item.Name
		}
		logAudit(db, r, "set_count", "item_shelf", is.ID, entityName,
			auditDetails(map[string]any{"count": *body.Count}))
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"id":    is.ID,
			"count": *body.Count,
		})
	}
}

// ── Move item between shelves ────────────────────────────────────────────

func handleMoveItem(db *gorm.DB) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			ItemID        uint `json:"itemId"`
			SourceShelfID uint `json:"sourceShelfId"`
			TargetShelfID uint `json:"targetShelfId"`
			Quantity      int  `json:"quantity"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			errorJSON(w, http.StatusBadRequest, "invalid JSON")
			return
		}
		if body.SourceShelfID == body.TargetShelfID {
			errorJSON(w, http.StatusBadRequest, "source and target shelf must be different")
			return
		}
		if !validQty(body.Quantity) {
			errorJSON(w, http.StatusBadRequest, "quantity must be 1–9999")
			return
		}

		var qty int
		var src, tgt Shelf
		var itemName string
		err := db.Transaction(func(tx *gorm.DB) error {
			// Validate source and target shelves exist
			if err := tx.First(&src, body.SourceShelfID).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return fmt.Errorf("%w: source", ErrShelfNotFound)
				}
				return err
			}
			if err := tx.First(&tgt, body.TargetShelfID).Error; err != nil {
				if errors.Is(err, gorm.ErrRecordNotFound) {
					return fmt.Errorf("%w: target", ErrShelfNotFound)
				}
				return err
			}

			var source ItemShelf
			if err := tx.Where("item_id = ? AND shelf_id = ?", body.ItemID, body.SourceShelfID).First(&source).Error; err != nil {
				return err
			}

			// Load the item name for the audit trail (the source row FK
			// guarantees the item exists).
			var it Item
			if err := tx.First(&it, body.ItemID).Error; err != nil {
				return err
			}
			itemName = it.Name

			// Reject requests that ask for more than available
			if body.Quantity > source.Count {
				return fmt.Errorf("%w: requested %d, available %d", ErrInsufficientCount, body.Quantity, source.Count)
			}
			qty = body.Quantity

			// Decrement source (MAX(0, ...) prevents negative counts defensively)
			result := tx.Model(&source).Update("count", gorm.Expr("MAX(0, count - ?)", qty))
			if result.Error != nil {
				return result.Error
			}
			if result.RowsAffected == 0 {
				return fmt.Errorf("%w: source row changed", ErrConcurrentModification)
			}
			if source.Count-qty <= 0 {
				if err := tx.Delete(&source).Error; err != nil {
					return err
				}
			}

			// Increment or create target
			var target ItemShelf
			lookupErr := tx.Where("item_id = ? AND shelf_id = ?", body.ItemID, body.TargetShelfID).First(&target).Error
			switch {
			case lookupErr == nil:
				// Conditional increment: same 9999 ceiling as direct PATCH.
				// A blocked update rolls back the source decrement above.
				result := tx.Model(&ItemShelf{}).
					Where("id = ? AND count + ? <= ?", target.ID, qty, maxQuantity).
					Update("count", gorm.Expr("count + ?", qty))
				if result.Error != nil {
					return result.Error
				}
				if result.RowsAffected == 0 {
					return ErrCountCeiling
				}
			case errors.Is(lookupErr, gorm.ErrRecordNotFound):
				// qty is validated by validQty (1–maxQuantity), so a new
				// target row starts within the ceiling.
				if err := tx.Create(&ItemShelf{ItemID: body.ItemID, ShelfID: body.TargetShelfID, Count: qty}).Error; err != nil {
					return err
				}
			default:
				// Not-found is the only error that means "no target row";
				// a real DB error must abort instead of falling through to
				// a doomed INSERT.
				return lookupErr
			}
			// The target is where the item now lives — remember it so an
			// out-of-stock restock scan lands here.
			return tx.Model(&Item{}).Where("id = ?", body.ItemID).Update("last_shelf_id", body.TargetShelfID).Error
		})

		if err != nil {
			GetLogger().Error("move item transaction failed: %v", err)
			if errors.Is(err, ErrInsufficientCount) || errors.Is(err, ErrConcurrentModification) {
				writeJSON(w, http.StatusConflict, map[string]string{"error": err.Error()})
				return
			}
			if errors.Is(err, ErrShelfNotFound) {
				errorJSON(w, http.StatusBadRequest, "source or target shelf does not exist")
				return
			}
			if errors.Is(err, ErrCountCeiling) {
				errorJSON(w, http.StatusBadRequest, msgCountRange)
				return
			}
			if errors.Is(err, gorm.ErrRecordNotFound) {
				errorJSON(w, http.StatusNotFound, "item not on source shelf")
				return
			}
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "internal server error"})
			return
		}

		logAudit(db, r, "move", "item", body.ItemID, itemName,
			auditDetails(map[string]any{"qty": qty, "from_shelf": src.Name, "to_shelf": tgt.Name}))

		writeJSON(w, http.StatusOK, map[string]interface{}{
			"moved": qty,
		})
	}
}
