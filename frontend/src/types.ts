/** Shared types for the freezer app frontend. */

export interface Item {
  id: number;
  name: string;
  barcodes?: ItemBarcode[];
  shelves?: ItemShelf[];
  /** Shelf the item was last seen on (scan/restock/move/set-count).
   *  Present only when known; used to land out-of-stock restock scans
   *  back on the item's home shelf. */
  lastShelfId?: number;
}

export interface ItemBarcode {
  id?: number;
  barcode: string;
}

export interface ItemShelf {
  id: number;
  itemId: number;
  shelfId: number;
  count: number;
}

export interface Shelf {
  id: number;
  name: string;
  listId: number;
  /** Sort position within the list (ascending). Optional because test
   *  fixtures build shelves without it; the UI relies on the array order
   *  returned by GET /api/shelves, not this field. */
  position?: number;
}

export interface List {
  id: number;
  name: string;
}

export interface ApiError extends Error {
  status?: number;
  error?: string;
  item?: Item; // carried on 409 Conflict
}

/** Status feedback shown after scan/add operations. */
export interface StatusFeedback {
  type: "success" | "error";
  text: string;
}

/** Shape carried when a duplicate-barcode conflict (409) response arrives. */
export interface DuplicateOfferData {
  barcode: string;
  existing: Item;
}

/** Describes a pending delete confirmation. */
export interface DeleteAction {
  type: "single" | "bulk" | "hard";
  id?: number;
  name?: string;
}

/** Audit log entry for the notification feed. */
export interface AuditLog {
  id: number;
  user_id: number;
  user_name: string;
  action: string;
  entity_type: string;
  entity_id: number;
  entity_name: string;
  details: string;
  created_at: string;
}

// ── API response types ─────────────────────────────────────────────────

export interface ScanResult {
  action: "updated" | "create";
  item?: Item;
  barcode?: string;
}

export interface CreateResult {
  error?: string;
  item?: Item;
}

export interface DeleteResult {
  deleted: boolean;
  hard?: boolean;
}

export interface MoveResult {
  moved: number;
}

export interface AuthCheckResult {
  authenticated: boolean;
}

export interface AuthResult {
  ok: boolean;
}

export interface HealthCheckResult {
  status: string;
}

export interface LinkBarcodeResult {
  item: Item;
}

export interface LookupResult {
  found: boolean;
  item?: Item;
}
