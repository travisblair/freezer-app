import { describe, it, expect } from "vitest";
import { render, screen } from "@solidjs/testing-library";
import NotificationsModal from "./NotificationsModal";
import type { AuditLog } from "../types";

function log(over: Partial<AuditLog>): AuditLog {
  return {
    id: 1,
    user_id: 1,
    user_name: "Travis",
    action: "scan",
    entity_type: "item",
    entity_id: 5,
    entity_name: "Bacon",
    details: "{}",
    created_at: new Date().toISOString(),
    ...over,
  };
}

describe("NotificationsModal", () => {
  it("renders the item name in every item-mutation line", () => {
    const logs: AuditLog[] = [
      log({ action: "scan", details: JSON.stringify({ shelf: "Shelf 1", mode: "increment", quantity: 1 }) }),
      log({ action: "scan", details: JSON.stringify({ shelf: "Shelf 1", mode: "decrement", quantity: 2 }) }),
      log({ action: "restock", details: JSON.stringify({ shelf: "Shelf 1", quantity: 3 }) }),
      log({ action: "set_count", details: JSON.stringify({ count: 5 }) }),
      log({ action: "move", details: JSON.stringify({ qty: 2, from_shelf: "Shelf 1", to_shelf: "Shelf 2" }) }),
      log({ action: "create", details: "{}" }),
    ];
    render(() => <NotificationsModal logs={logs} onClose={() => {}} />);

    expect(screen.getByText("scanned +1 Bacon in Shelf 1")).toBeTruthy();
    expect(screen.getByText("scanned \u22122 Bacon in Shelf 1")).toBeTruthy();
    expect(screen.getByText("restocked +3 Bacon in Shelf 1")).toBeTruthy();
    expect(screen.getByText("set count to 5 for Bacon")).toBeTruthy();
    expect(screen.getByText("moved Bacon (2) from Shelf 1 \u2192 Shelf 2")).toBeTruthy();
    expect(screen.getByText("added Bacon")).toBeTruthy();
  });
});
