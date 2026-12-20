import { describe, expect, it } from "vitest";
import { acBuildTimeline, acIsOpen, acStatusLine, toAccountOrder } from "../../aranya-next/src/lib/account-data";
import type { Order } from "../../aranya-next/src/lib/types";

// Pre-production audit #49: every open order read "Arriving undefined",
// cancelled/refunded orders counted as live shipments, and unpaid orders
// said the payment had been received.
const order = (status: string, extra: Partial<Order> = {}): Order => ({
  id: "cmabc000000000000000xyz12",
  status,
  market: "INTL",
  currency: "USD",
  total: "24.99",
  createdAt: "2026-12-01T10:00:00.000Z",
  shippingAddress: {},
  items: [],
  timeline: [],
  ...extra,
} as unknown as Order);

describe("account order status (audit #49)", () => {
  it("never prints an estimate that does not exist", () => {
    for (const status of ["PENDING", "PAID", "PROCESSING", "SHIPPED", "DELIVERED", "CANCELLED", "REFUNDED"]) {
      expect(acStatusLine(toAccountOrder(order(status)))).not.toMatch(/undefined|null/);
    }
    expect(acStatusLine(toAccountOrder(order("SHIPPED")))).toBe("On its way");
    expect(acStatusLine(toAccountOrder(order("PAID")))).toBe("Being prepared");
  });

  it("shows an unpaid order as awaiting payment, not as payment received", () => {
    const pending = toAccountOrder(order("PENDING"));
    expect(pending.status).toBe("awaiting_payment");
    expect(acStatusLine(pending)).toBe("Awaiting payment");
    const placed = acBuildTimeline(pending)[0]!;
    expect(placed.state).toBe("active");
    expect(placed.note).not.toMatch(/payment\.$/);
    expect(placed.note).toMatch(/waiting for the payment/);
  });

  it("treats cancelled and refunded orders as finished, with no active step", () => {
    for (const status of ["CANCELLED", "REFUNDED"]) {
      const o = toAccountOrder(order(status, { timeline: [{ status: "PENDING", createdAt: "2026-12-01T10:00:00.000Z" }] } as Partial<Order>));
      expect(acIsOpen(o.status)).toBe(false);
      const steps = acBuildTimeline(o);
      expect(steps.some((s) => s.state === "active")).toBe(false);
      expect(steps.filter((s) => s.state === "done").map((s) => s.key)).toEqual(["placed"]);
    }
    expect(["PENDING", "PAID", "PROCESSING", "SHIPPED"].every((s) => acIsOpen(toAccountOrder(order(s)).status))).toBe(true);
    expect(acIsOpen(toAccountOrder(order("DELIVERED")).status)).toBe(false);
  });

  it("dates a delivery by its delivery event, not by when the order was placed", () => {
    const delivered = toAccountOrder(order("DELIVERED", {
      timeline: [
        { status: "PENDING", createdAt: "2026-12-01T10:00:00.000Z" },
        { status: "DELIVERED", createdAt: "2026-12-06T15:00:00.000Z" },
      ],
    } as Partial<Order>));
    expect(acStatusLine(delivered)).toBe("Delivered 6 Dec 2026");
    expect(acStatusLine(toAccountOrder(order("DELIVERED")))).toBe("Delivered");
  });
});

// Pre-production audit #55: order lines guessed the pack size (rounded to
// 50/100/250 g) and converted prices with a fixed /148 rate.
describe("account order lines (audit #55)", () => {
  const line = (weight: number, unitPrice: string) => ({
    quantity: 2, unitPrice,
    product: { id: "p1", slug: "whole-cloves", name: "Whole Cloves" },
    variant: { id: "v1", weight },
  });

  it("keeps the real pack size and the charged currency only", () => {
    const usd = toAccountOrder(order("DELIVERED", { items: [line(75, "6.40"), line(500, "21.00")] } as Partial<Order>));
    expect(usd.items.map((it) => it.weight)).toEqual(["75g", "500g"]);
    expect(usd.items[0]).toMatchObject({ usd: 6.4, lkr: 0, backendIds: { productId: "p1", variantId: "v1" } });

    const lkr = toAccountOrder(order("DELIVERED", { currency: "LKR", items: [line(100, "1850")] } as Partial<Order>));
    expect(lkr.items[0]).toMatchObject({ lkr: 1850, usd: 0, weight: "100g" });
  });
});
