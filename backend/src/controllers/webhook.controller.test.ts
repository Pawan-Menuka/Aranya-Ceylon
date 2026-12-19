/**
 * Regression tests for the payment webhooks (KNOWN_ISSUES #3, #4, #15, #16)
 * and stock reservation at checkout (roadmap).
 *
 *  #3  — idempotency: a duplicate delivery must NOT re-process the same payment.
 *  #4  — regular-item stock is reserved at checkout-intent time, not here —
 *        confirmOrderPaid must never touch it (superseded the old oversell
 *        detect-and-flag path). Gift-component stock is still decremented
 *        here (remaining-surfaces audit #11) and is separately tested.
 *  #15 — PayHere webhook rejects wrong merchant_id and mismatched amount.
 *  #16 — a failed payment does NOT cancel the order (retry is allowed); an
 *        explicit cancellation does, and must release the reserved stock
 *        (cancelOrderAndReleaseStock).
 *
 * Uses an in-memory fake of prisma that models the conditional updateMany
 * semantics the real fixes rely on. No DB needed.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { requestDouble, responseDouble } from '../test/httpDoubles.js';

const store = vi.hoisted(() => {
    interface OrderRow {
        id: string; status: string; userId: string | null;
        total: number; currency: string; paymentIntentId: string | null;
        couponId?: string | null; cartId?: string | null;
        market?: string; userEmail?: string | null; guestEmail?: string | null;
    }
    interface ItemRow { orderId: string; variantId: string; productId: string; quantity: number; }
    interface VariantRow { id: string; stock: number; productId?: string; weight?: number; market?: string; }
    interface EventRow { orderId: string; status: string; note: string; }
    interface ProductRow { id: string; slug: string; name: string; }
    interface GiftSetRow { slug: string; jar: string; contents: string[]; }
    type OrderWhere = { id?: string; status?: string; paymentIntentId?: string };
    type IdWhere = { where: { id: string } };
    type VariantStock = { stock: { increment?: number; decrement?: number } };

    const s = {
        orders: [] as OrderRow[],
        items: [] as ItemRow[],
        variants: [] as VariantRow[],
        events: [] as EventRow[],
        carts: [] as { id: string; userId: string | null }[],
        coupons: [] as { id: string; usageCount: number }[],
        products: [] as ProductRow[],
        giftSets: [] as GiftSetRow[],
        cartItemsDeleted: 0,
        // Catalogue reads made while resolving gift-box components, and the
        // options the payment transaction was opened with (audit #33).
        catalogReads: 0,
        txOptions: [] as unknown[],
        webhookEvents: [] as Array<{ gateway: string; eventType: string; eventId: string | null; orderId: string | null; payload: unknown }>,
    };

    // Does an order row satisfy a `where` of scalar fields?
    const matchOrder = (o: OrderRow, where: OrderWhere) =>
        (where.id === undefined || o.id === where.id) &&
        (where.status === undefined || o.status === where.status) &&
        (where.paymentIntentId === undefined || o.paymentIntentId === where.paymentIntentId);

    const db = {
        order: {
            updateMany: async ({ where, data }: { where: OrderWhere; data: { status: string } }) => {
                const matched = s.orders.filter((o) => matchOrder(o, where));
                matched.forEach((o) => { o.status = data.status; });
                return { count: matched.length };
            },
            findUnique: async ({ where, include }: { where: OrderWhere; include?: { items?: boolean; user?: boolean } }) => {
                const o = s.orders.find((x) => matchOrder(x, where));
                if (!o) return null;
                const row: OrderRow & { items?: ItemRow[]; user?: { email: string | null } | null } = { ...o };
                if (include?.items) row.items = s.items.filter((i) => i.orderId === o.id);
                if (include?.user) row.user = o.userId ? { email: o.userEmail ?? null } : null;
                return row;
            },
        },
        variant: {
            updateMany: async ({ where, data }: { where: { id: string; stock?: { gte: number } }; data: { stock: { decrement: number } } }) => {
                const v = s.variants.find((x) => x.id === where.id);
                const minStock = where.stock?.gte ?? 0;
                if (!v || v.stock < minStock) return { count: 0 };
                v.stock -= data.stock.decrement;
                return { count: 1 };
            },
            // Used by cancelOrderAndReleaseStock to release stock reserved at
            // checkout-intent time (roadmap: stock reservation at checkout).
            update: async ({ where, data }: IdWhere & { data: VariantStock }) => {
                const v = s.variants.find((x) => x.id === where.id);
                if (!v) throw new Error('NOT_FOUND');
                if (data.stock?.increment !== undefined) v.stock += data.stock.increment;
                return v;
            },
            findMany: async ({ where }: { where: { productId: { in: string[] }; market: { in: string[] } } }) => {
                s.catalogReads++;
                return s.variants.filter((v) => where.productId.in.includes(v.productId ?? '') && where.market.in.includes(v.market ?? ''));
            },
            findFirst: async ({ where }: { where: { productId?: string; weight?: number; market?: { in: string[] } | string } }) => {
                s.catalogReads++;
                const marketOk = (v: VariantRow) =>
                    where.market === undefined ||
                    (typeof where.market === 'string'
                        ? v.market === where.market
                        : where.market.in.includes(v.market ?? ''));
                return s.variants.find((v) =>
                    (where.productId === undefined || v.productId === where.productId) &&
                    (where.weight === undefined || v.weight === where.weight) &&
                    marketOk(v),
                ) ?? null;
            },
        },
        product: {
            findUnique: async ({ where }: IdWhere) => { s.catalogReads++; return s.products.find((p) => p.id === where.id) ?? null; },
            findFirst: async ({ where }: { where: { name: string } }) => { s.catalogReads++; return s.products.find((p) => p.name === where.name) ?? null; },
            findMany: async ({ where }: { where: { id?: { in: string[] }; name?: { in: string[] } } }) => {
                s.catalogReads++;
                return s.products.filter((p) => (where.id ? where.id.in.includes(p.id) : true) && (where.name ? where.name.in.includes(p.name) : true));
            },
        },
        giftSet: {
            findUnique: async ({ where }: { where: { slug: string } }) => { s.catalogReads++; return s.giftSets.find((g) => g.slug === where.slug) ?? null; },
            findMany: async ({ where }: { where: { slug: { in: string[] } } }) => { s.catalogReads++; return s.giftSets.filter((g) => where.slug.in.includes(g.slug)); },
        },
        orderEvent: {
            create: async ({ data }: { data: EventRow }) => { s.events.push(data); return data; },
        },
        coupon: {
            update: async ({ where, data }: IdWhere & { data: { usageCount?: { increment?: number; decrement?: number } } }) => {
                const c = s.coupons.find((x) => x.id === where.id);
                if (c && data.usageCount?.increment) c.usageCount += data.usageCount.increment;
                if (c && data.usageCount?.decrement) c.usageCount -= data.usageCount.decrement;
                return c;
            },
        },
        cart: {
            findUnique: async ({ where }: { where: { userId: string } }) => s.carts.find((c) => c.userId === where.userId) ?? null,
        },
        cartItem: {
            deleteMany: async () => { s.cartItemsDeleted++; return { count: 1 }; },
        },
        webhookEvent: {
            create: async ({ data }: { data: { gateway: string; eventType: string; eventId: string | null; orderId: string | null; payload: unknown } }) => { s.webhookEvents.push(data); return data; },
        },
    };
    // Used by reportPaymentForClosedOrder to report a late payment only once.
    Object.assign(db.orderEvent, {
        findFirst: async ({ where }: { where: { orderId: string; note: { startsWith: string } } }) =>
            s.events.find((e) => e.orderId === where.orderId && e.note.startsWith(where.note.startsWith)) ?? null,
    });

    return { s, db };
});

vi.mock('../lib/prisma.js', () => ({
    prisma: {
        ...store.db,
        // Returns the callback's value so confirmOrderPaid can hand back the
        // email payload from inside the transaction.
        $transaction: async (fn: (tx: typeof store.db) => Promise<unknown>, options?: unknown) => {
            store.s.txOptions.push(options);
            return fn(store.db);
        },
    },
}));

vi.mock('../services/stripe.service.js', () => ({ constructWebhookEvent: vi.fn() }));
vi.mock('../services/payhere.service.js', () => ({ verifyPayHereNotification: vi.fn() }));
vi.mock('../services/email.service.js', () => ({
    sendOrderConfirmation: vi.fn().mockResolvedValue(undefined),
    sendNewOrderAdminNotification: vi.fn().mockResolvedValue(undefined),
    sendPaymentForClosedOrderAlert: vi.fn().mockResolvedValue(undefined),
    sendGatewayReversalAlert: vi.fn().mockResolvedValue(undefined),
}));

import { confirmOrderPaid, cancelOrderAndReleaseStock, stripeWebhook, payHereWebhook } from './webhook.controller.js';
import { constructWebhookEvent } from '../services/stripe.service.js';
import { verifyPayHereNotification } from '../services/payhere.service.js';
import { sendOrderConfirmation, sendNewOrderAdminNotification, sendPaymentForClosedOrderAlert, sendGatewayReversalAlert } from '../services/email.service.js';

const { s } = store;

// Minimal Express res double.
const mockRes = responseDouble;
const stripeRequest = () => requestDouble({ headers: { 'stripe-signature': 'sig' }, body: Buffer.from('{}') });
type StripeEvent = ReturnType<typeof constructWebhookEvent>;
function stripeEvent(fields: { id?: string; type: string; data: { object: Record<string, unknown> } }): StripeEvent {
    const object = fields.type === 'payment_intent.succeeded'
        ? { amount_received: 250000, currency: 'lkr', ...fields.data.object }
        : fields.data.object;
    return { ...fields, data: { object } } as unknown as StripeEvent;
}

beforeEach(() => {
    vi.clearAllMocks();
    s.orders = [{
        id: 'order_1', status: 'PENDING', userId: 'user_1', cartId: 'cart_1',
        total: 2500, currency: 'LKR', paymentIntentId: 'pi_123',
        market: 'LOCAL', userEmail: 'buyer@example.com',
    }];
    s.items = [
        { orderId: 'order_1', variantId: 'var_a', productId: 'prod_a', quantity: 2 },
        { orderId: 'order_1', variantId: 'var_b', productId: 'prod_b', quantity: 1 },
    ];
    s.variants = [{ id: 'var_a', stock: 10 }, { id: 'var_b', stock: 5 }];
    s.events = [];
    s.carts = [{ id: 'cart_1', userId: 'user_1' }];
    s.coupons = [];
    // Neither product resolves to a 'gift-' slug by default — non-gift
    // orders exercise no gift-set lookups at all (regression coverage for #11).
    s.products = [{ id: 'prod_a', slug: 'ceylon-cinnamon', name: 'Ceylon Cinnamon Quills' }, { id: 'prod_b', slug: 'black-pepper', name: 'Black Peppercorns' }];
    s.giftSets = [];
    s.cartItemsDeleted = 0;
    s.catalogReads = 0;
    s.txOptions = [];
    s.webhookEvents = [];
    process.env.PAYHERE_MERCHANT_ID = 'MERCHANT_OK';
    vi.mocked(verifyPayHereNotification).mockReturnValue(true);
});

// ── #3 / #4 ─────────────────────────────────────────────────────────────
describe('confirmOrderPaid — #3 idempotency', () => {
    it('marks the order PAID exactly once, without touching regular-item stock', async () => {
        await confirmOrderPaid('order_1', 'ref', 'Stripe');
        expect(s.orders[0]!.status).toBe('PAID');
        expect(s.variants.find((v) => v.id === 'var_a')!.stock).toBe(10); // unchanged — reserved earlier at checkout
        expect(s.cartItemsDeleted).toBe(1);
    });

    it('is a no-op on a duplicate delivery', async () => {
        await confirmOrderPaid('order_1', 'ref', 'Stripe');
        await confirmOrderPaid('order_1', 'ref', 'Stripe');
        expect(s.variants.find((v) => v.id === 'var_a')!.stock).toBe(10); // untouched either way
        expect(s.events.filter((e) => e.note.includes('Payment confirmed'))).toHaveLength(1);
    });

    it('clears the source cart for a GUEST order (userId null, cartId set)', async () => {
        s.orders[0]!.userId = null; // guest order
        await confirmOrderPaid('order_1', 'ref', 'Stub');
        expect(s.orders[0]!.status).toBe('PAID');
        expect(s.cartItemsDeleted).toBe(1); // cleared via cartId, not userId
    });
});

describe('confirmOrderPaid — #4 stock reservation superseded the old oversell path', () => {
    it('never touches regular-item variant stock — it was already reserved at checkout-intent time', async () => {
        // Previously confirmOrderPaid decremented stock here and flagged an
        // "OVERSOLD" event on insufficient stock. Stock is now reserved
        // earlier, at checkout-intent creation (see checkout.controller.ts),
        // so confirmation must leave it untouched regardless of its value.
        s.variants.find((v) => v.id === 'var_a')!.stock = 1; // even "already low"
        await confirmOrderPaid('order_1', 'ref', 'PayHere');
        expect(s.orders[0]!.status).toBe('PAID');
        expect(s.variants.find((v) => v.id === 'var_a')!.stock).toBe(1); // unchanged
        expect(s.events.some((e) => e.note.includes('OVERSOLD'))).toBe(false);
    });
});

describe('cancelOrderAndReleaseStock', () => {
    it('releases every item\'s reserved stock and marks the order CANCELLED', async () => {
        const beforeA = s.variants.find((v) => v.id === 'var_a')!.stock;
        const beforeB = s.variants.find((v) => v.id === 'var_b')!.stock;

        await cancelOrderAndReleaseStock('order_1', 'test cancel');

        expect(s.orders[0]!.status).toBe('CANCELLED');
        expect(s.variants.find((v) => v.id === 'var_a')!.stock).toBe(beforeA + 2); // qty 2 from beforeEach
        expect(s.variants.find((v) => v.id === 'var_b')!.stock).toBe(beforeB + 1); // qty 1
        expect(s.events.some((e) => e.note === 'test cancel')).toBe(true);
    });

    it('never releases stock for an order that already got PAID (idempotent against a race)', async () => {
        await confirmOrderPaid('order_1', 'ref', 'Stripe');
        const stockAfterPaid = s.variants.find((v) => v.id === 'var_a')!.stock;

        await cancelOrderAndReleaseStock('order_1', 'late cancel attempt');

        expect(s.orders[0]!.status).toBe('PAID'); // not flipped to CANCELLED
        expect(s.variants.find((v) => v.id === 'var_a')!.stock).toBe(stockAfterPaid); // untouched
    });

    it('does not double-release stock when called twice on an already-cancelled order', async () => {
        await cancelOrderAndReleaseStock('order_1', 'first cancel');
        const stockAfterFirstCancel = s.variants.find((v) => v.id === 'var_a')!.stock;

        await cancelOrderAndReleaseStock('order_1', 'second cancel attempt');

        expect(s.variants.find((v) => v.id === 'var_a')!.stock).toBe(stockAfterFirstCancel);
    });

    it('releases the coupon-usage reservation claimed at checkout (coupon-reuse fix)', async () => {
        s.orders[0]!.couponId = 'coupon_1';
        s.coupons = [{ id: 'coupon_1', usageCount: 1 }]; // claimed when the order was created

        await cancelOrderAndReleaseStock('order_1', 'test cancel');

        expect(s.coupons[0]!.usageCount).toBe(0);
    });

    it('does not touch coupons for an order without one', async () => {
        s.coupons = [{ id: 'coupon_1', usageCount: 1 }];
        await cancelOrderAndReleaseStock('order_1', 'test cancel');
        expect(s.coupons[0]!.usageCount).toBe(1);
    });

    it('does not double-release the coupon when called twice on an already-cancelled order', async () => {
        s.orders[0]!.couponId = 'coupon_1';
        s.coupons = [{ id: 'coupon_1', usageCount: 1 }];

        await cancelOrderAndReleaseStock('order_1', 'first cancel');
        await cancelOrderAndReleaseStock('order_1', 'second cancel attempt');

        expect(s.coupons[0]!.usageCount).toBe(0); // released once, not twice
    });
});

describe('confirmOrderPaid — #11 gift-set component stock', () => {
    it('decrements each listed component by the box quantity, matched by name + jar weight + market', async () => {
        // Replace item 'a' with a gift-box line: 2 boxes of "The Ceylon Classic"
        // (jar 50g), whose one listed component is "Ceylon Cinnamon Quills".
        s.items[0]!.productId = 'prod_giftbox';
        s.items[0]!.quantity = 2;
        s.products.push({ id: 'prod_giftbox', slug: 'gift-classic', name: 'The Ceylon Classic' });
        s.giftSets = [{ slug: 'classic', jar: '50g', contents: ['Ceylon Cinnamon Quills'] }];
        // The component's own sellable 50g/LOCAL variant, separate from the
        // gift box's own synthetic variant ('var_a').
        s.variants.push({ id: 'var_cinnamon_50_local', productId: 'prod_a', weight: 50, market: 'LOCAL', stock: 20 });

        await confirmOrderPaid('order_1', 'ref', 'Stripe');

        expect(s.orders[0]!.status).toBe('PAID');
        expect(s.variants.find((v) => v.id === 'var_cinnamon_50_local')!.stock).toBe(18); // 20 - 2
        expect(s.events.some((e) => e.note.includes('Gift-set component'))).toBe(false);
    });

    it('logs a manual-review event and still marks PAID when a component has no matching product', async () => {
        s.items[0]!.productId = 'prod_giftbox';
        s.products.push({ id: 'prod_giftbox', slug: 'gift-classic', name: 'The Ceylon Classic' });
        s.giftSets = [{ slug: 'classic', jar: '50g', contents: ['Some Discontinued Spice'] }];

        await confirmOrderPaid('order_1', 'ref', 'Stripe');

        expect(s.orders[0]!.status).toBe('PAID');
        expect(s.events.some((e) => e.note.includes('Gift-set component') && e.note.includes('no matching product'))).toBe(true);
    });

    it('logs a manual-review event when the component variant lacks stock, without failing the order', async () => {
        s.items[0]!.productId = 'prod_giftbox';
        s.items[0]!.quantity = 5;
        s.products.push({ id: 'prod_giftbox', slug: 'gift-classic', name: 'The Ceylon Classic' });
        s.giftSets = [{ slug: 'classic', jar: '50g', contents: ['Ceylon Cinnamon Quills'] }];
        s.variants.push({ id: 'var_cinnamon_50_local', productId: 'prod_a', weight: 50, market: 'LOCAL', stock: 1 }); // < 5 needed

        await confirmOrderPaid('order_1', 'ref', 'Stripe');

        expect(s.orders[0]!.status).toBe('PAID');
        expect(s.variants.find((v) => v.id === 'var_cinnamon_50_local')!.stock).toBe(1); // untouched
        expect(s.events.some((e) => e.note.includes('Gift-set component') && e.note.includes('insufficient stock'))).toBe(true);
    });

    // Pre-production audit #33: every query in this transaction is a network
    // round trip (~90 ms to Neon from Sri Lanka), and they run one at a time on
    // the transaction's connection. Three lookups per component blew Prisma's
    // 5 s default on a big gift order, rolling the payment back on every retry.
    it('resolves every gift-box component in a fixed number of reads, under an explicit timeout', async () => {
        s.items[0]!.productId = 'prod_giftbox';
        s.items[1]!.productId = 'prod_giftbox2';
        s.products.push(
            { id: 'prod_giftbox', slug: 'gift-classic', name: 'The Ceylon Classic' },
            { id: 'prod_giftbox2', slug: 'gift-curry', name: 'The Curry Box' },
            { id: 'prod_c', slug: 'cardamom', name: 'Green Cardamom' },
        );
        s.giftSets = [
            { slug: 'classic', jar: '50g', contents: ['Ceylon Cinnamon Quills', 'Black Peppercorns', 'Green Cardamom'] },
            { slug: 'curry', jar: '100g', contents: ['Black Peppercorns', 'Green Cardamom'] },
        ];
        s.variants.push(
            { id: 'v_cin_50', productId: 'prod_a', weight: 50, market: 'LOCAL', stock: 20 },
            { id: 'v_pep_50', productId: 'prod_b', weight: 50, market: 'BOTH', stock: 20 },
            { id: 'v_car_50', productId: 'prod_c', weight: 50, market: 'LOCAL', stock: 20 },
            { id: 'v_pep_100', productId: 'prod_b', weight: 100, market: 'LOCAL', stock: 20 },
            { id: 'v_car_100', productId: 'prod_c', weight: 100, market: 'INTERNATIONAL', stock: 20 }, // wrong market
        );

        await confirmOrderPaid('order_1', 'ref', 'Stripe');

        expect(s.orders[0]!.status).toBe('PAID');
        expect(s.catalogReads).toBeLessThanOrEqual(4); // was 1 + 2 per box + 2 per component (12 here)
        const stockOf = (id: string) => s.variants.find((v) => v.id === id)!.stock;
        expect([stockOf('v_cin_50'), stockOf('v_pep_50'), stockOf('v_car_50')]).toEqual([18, 18, 18]); // 2 classic boxes
        expect(stockOf('v_pep_100')).toBe(19); // 1 curry box
        expect(stockOf('v_car_100')).toBe(20); // no LOCAL 100g cardamom variant → flagged, untouched
        expect(s.events.some((e) => e.note.includes('Green Cardamom: no 100g variant for LOCAL'))).toBe(true);
        expect(s.txOptions[0]).toEqual(expect.objectContaining({ timeout: expect.any(Number) }));
        expect((s.txOptions[0] as { timeout: number }).timeout).toBeGreaterThanOrEqual(15_000);
    });

    it('does not look up any gift set for a normal (non-gift) order', async () => {
        // Default beforeEach data has no 'gift-' slugs — this just documents
        // that a normal order never touches giftSet/product lookups at all.
        await confirmOrderPaid('order_1', 'ref', 'Stripe');
        expect(s.events.some((e) => e.note.includes('Gift-set component'))).toBe(false);
    });
});

describe('confirmOrderPaid — #5 coupon redemption is claimed at checkout, not here', () => {
    // The usage-count claim moved to order-creation time (checkout.controller.ts,
    // reserved atomically alongside stock) to close the coupon-reuse
    // vulnerability where several PENDING orders could each pass a stale
    // usage-limit check before any of them paid. Payment confirmation must
    // now leave an already-claimed count untouched, paid or not.
    it('never touches usageCount on payment — it was already claimed when the order was created', async () => {
        s.orders[0]!.couponId = 'coupon_1';
        s.coupons = [{ id: 'coupon_1', usageCount: 1 }]; // claimed at order-creation

        await confirmOrderPaid('order_1', 'ref', 'Stripe');
        expect(s.coupons[0]!.usageCount).toBe(1);

        // Duplicate delivery must not touch it either
        await confirmOrderPaid('order_1', 'ref', 'Stripe');
        expect(s.coupons[0]!.usageCount).toBe(1);
    });

    it('does not touch coupons for an order without one', async () => {
        s.coupons = [{ id: 'coupon_1', usageCount: 0 }];
        await confirmOrderPaid('order_1', 'ref', 'Stripe');
        expect(s.coupons[0]!.usageCount).toBe(0);
    });
});

describe('confirmOrderPaid — order confirmation email', () => {
    it('sends one confirmation on the first PAID flip and none on a duplicate', async () => {
        await confirmOrderPaid('order_1', 'ref', 'Stripe');
        await confirmOrderPaid('order_1', 'ref', 'Stripe');
        expect(sendOrderConfirmation).toHaveBeenCalledTimes(1);
        expect(vi.mocked(sendOrderConfirmation).mock.calls[0]![0]).toMatchObject({
            to: 'buyer@example.com', orderId: 'order_1', currency: 'LKR', market: 'LOCAL',
        });
    });

    it('emails the guest address when the order has no user', async () => {
        s.orders[0]!.userId = null;
        s.orders[0]!.guestEmail = 'guest@example.com';
        await confirmOrderPaid('order_1', 'ref', 'Stub');
        expect(sendOrderConfirmation).toHaveBeenCalledWith(
            expect.objectContaining({ to: 'guest@example.com' }),
        );
    });

    it('does not send when neither a user nor a guest email is present', async () => {
        s.orders[0]!.userId = null;
        s.orders[0]!.guestEmail = null;
        await confirmOrderPaid('order_1', 'ref', 'Stub');
        expect(sendOrderConfirmation).not.toHaveBeenCalled();
    });
});

describe('confirmOrderPaid — admin new-order notification (roadmap: operational hardening)', () => {
    it('notifies the admin once on the first PAID flip and not on a duplicate', async () => {
        await confirmOrderPaid('order_1', 'ref', 'Stripe');
        await confirmOrderPaid('order_1', 'ref', 'Stripe');

        expect(sendNewOrderAdminNotification).toHaveBeenCalledTimes(1);
        expect(vi.mocked(sendNewOrderAdminNotification).mock.calls[0]![0]).toMatchObject({
            orderId: 'order_1', currency: 'LKR', market: 'LOCAL', itemCount: 2,
        });
    });

    it('still notifies the admin for a guest order with no email at all', async () => {
        s.orders[0]!.userId = null;
        s.orders[0]!.guestEmail = null;
        await confirmOrderPaid('order_1', 'ref', 'Stub');
        expect(sendNewOrderAdminNotification).toHaveBeenCalledTimes(1);
    });
});

describe('stripeWebhook — recorded payment validation', () => {
    const succeeded = (fields: Record<string, unknown> = {}) => {
        vi.mocked(constructWebhookEvent).mockReturnValue(stripeEvent({
            id: 'evt_paid', type: 'payment_intent.succeeded',
            data: { object: { id: 'pi_123', metadata: { orderId: 'order_1' }, ...fields } },
        }));
    };

    it('confirms a matching payment only once across duplicate deliveries', async () => {
        succeeded();
        await stripeWebhook(stripeRequest(), mockRes());
        await stripeWebhook(stripeRequest(), mockRes());
        expect(s.orders[0]!.status).toBe('PAID');
        expect(s.events.filter((event) => event.status === 'PAID')).toHaveLength(1);
        expect(sendOrderConfirmation).toHaveBeenCalledTimes(1);
        expect(s.cartItemsDeleted).toBe(1);
    });

    it.each([
        ['another intent', { id: 'pi_unrelated' }],
        ['underpayment', { amount_received: 249999 }],
        ['overpayment', { amount_received: 250001 }],
        ['another currency', { currency: 'usd' }],
    ])('rejects %s without changing an order or sending email', async (_name, fields) => {
        succeeded(fields);
        const res = mockRes();
        await stripeWebhook(stripeRequest(), res);
        expect(res.statusCode).toBe(400);
        expect(s.orders[0]!.status).toBe('PENDING');
        expect(s.events).toHaveLength(0);
        expect(s.cartItemsDeleted).toBe(0);
        expect(sendOrderConfirmation).not.toHaveBeenCalled();
        expect(s.webhookEvents).toHaveLength(1);
    });

    it('resolves a payment from its recorded intent when metadata is absent', async () => {
        succeeded({ metadata: {} });
        await stripeWebhook(stripeRequest(), mockRes());
        expect(s.orders[0]!.status).toBe('PAID');
    });

    it('requests a retry when checkout has not persisted its intent ID yet', async () => {
        s.orders[0]!.paymentIntentId = null;
        succeeded();
        const res = mockRes();
        await stripeWebhook(stripeRequest(), res);
        expect(res.statusCode).toBe(503);
        expect(s.orders[0]!.status).toBe('PENDING');
        expect(s.events).toHaveLength(0);
    });

    it('acknowledges an unrelated payment without mutating existing orders', async () => {
        succeeded({ id: 'pi_other', metadata: {} });
        const res = mockRes();
        await stripeWebhook(stripeRequest(), res);
        expect(res.body).toEqual({ received: true });
        expect(s.orders[0]!.status).toBe('PENDING');
        expect(s.events).toHaveLength(0);
    });

    it('uses integer cents for decimal USD totals', async () => {
        s.orders[0]!.total = 25.99;
        s.orders[0]!.currency = 'USD';
        succeeded({ amount_received: 2599, currency: 'usd' });
        await stripeWebhook(stripeRequest(), mockRes());
        expect(s.orders[0]!.status).toBe('PAID');
    });
});

// ── webhook event log (roadmap: replay/dispute debugging) ───────────────
describe('stripeWebhook — event log', () => {
    const stripeReq = stripeRequest;

    it('logs every verified delivery verbatim, linked to the order via metadata', async () => {
        vi.mocked(constructWebhookEvent).mockReturnValue(stripeEvent({
            id: 'evt_1',
            type: 'payment_intent.succeeded',
            data: { object: { id: 'pi_123', metadata: { orderId: 'order_1' } } },
        }));

        await stripeWebhook(stripeReq(), mockRes());

        expect(s.webhookEvents).toHaveLength(1);
        expect(s.webhookEvents[0]).toMatchObject({
            gateway: 'Stripe', eventType: 'payment_intent.succeeded', eventId: 'evt_1', orderId: 'order_1',
        });
    });

    it('logs a delivery it cannot resolve to an order with orderId null, without throwing', async () => {
        vi.mocked(constructWebhookEvent).mockReturnValue(stripeEvent({
            id: 'evt_2',
            type: 'charge.dispute.created',
            data: { object: { id: 'ch_1' } },
        }));

        await stripeWebhook(stripeReq(), mockRes());

        expect(s.webhookEvents).toHaveLength(1);
        expect(s.webhookEvents[0]).toMatchObject({ gateway: 'Stripe', eventType: 'charge.dispute.created', orderId: null });
    });

    it('never logs when signature verification fails', async () => {
        vi.mocked(constructWebhookEvent).mockImplementation(() => { throw new Error('bad sig'); });
        await stripeWebhook(stripeReq(), mockRes());
        expect(s.webhookEvents).toHaveLength(0);
    });
});

describe('payHereWebhook — event log', () => {
    it('logs a verified notification with the PayHere payment_id as eventId', async () => {
        await payHereWebhook(payHereReq(), mockRes());

        expect(s.webhookEvents).toHaveLength(1);
        expect(s.webhookEvents[0]).toMatchObject({
            gateway: 'PayHere', eventType: '2', eventId: 'ph_pay_1', orderId: 'order_1',
        });
    });

    it('never logs a notification with an invalid signature', async () => {
        vi.mocked(verifyPayHereNotification).mockReturnValue(false);
        await payHereWebhook(payHereReq(), mockRes());
        expect(s.webhookEvents).toHaveLength(0);
    });

    it('never logs a notification for the wrong merchant', async () => {
        await payHereWebhook(payHereReq({ merchant_id: 'SOMEONE_ELSE' }), mockRes());
        expect(s.webhookEvents).toHaveLength(0);
    });
});

// ── #15 PayHere cross-checks ────────────────────────────────────────────
function payHereReq(overrides: Record<string, string> = {}) {
    return requestDouble({
        body: {
            merchant_id: 'MERCHANT_OK',
            order_id: 'order_1',
            payment_id: 'ph_pay_1',
            payhere_amount: '2500.00',
            payhere_currency: 'LKR',
            status_code: '2',
            md5sig: 'sig',
            ...overrides,
        },
    });
}

describe('payHereWebhook — #15 cross-checks', () => {
    it('confirms the order when merchant, amount and currency all match', async () => {
        await payHereWebhook(payHereReq(), mockRes());
        expect(s.orders[0]!.status).toBe('PAID');
    });

    it('rejects a notification for a different merchant', async () => {
        const res = mockRes();
        await payHereWebhook(payHereReq({ merchant_id: 'SOMEONE_ELSE' }), res);
        expect(res.statusCode).toBe(400);
        expect(s.orders[0]!.status).toBe('PENDING'); // never confirmed
    });

    it('rejects a tampered amount', async () => {
        const res = mockRes();
        await payHereWebhook(payHereReq({ payhere_amount: '1.00' }), res);
        expect(res.statusCode).toBe(400);
        expect(s.orders[0]!.status).toBe('PENDING');
    });

    it('rejects a mismatched currency', async () => {
        const res = mockRes();
        await payHereWebhook(payHereReq({ payhere_currency: 'USD' }), res);
        expect(res.statusCode).toBe(400);
        expect(s.orders[0]!.status).toBe('PENDING');
    });

    it('rejects an invalid signature before anything else', async () => {
        vi.mocked(verifyPayHereNotification).mockReturnValue(false);
        const res = mockRes();
        await payHereWebhook(payHereReq(), res);
        expect(res.statusCode).toBe(400);
        expect(s.orders[0]!.status).toBe('PENDING');
    });
});

// ── #16 failed payments don't cancel ────────────────────────────────────
describe('payHereWebhook — #16 failure handling', () => {
    it('leaves the order PENDING on a failed payment (-2) and logs it', async () => {
        await payHereWebhook(payHereReq({ status_code: '-2' }), mockRes());
        expect(s.orders[0]!.status).toBe('PENDING'); // NOT cancelled — retry allowed
        expect(s.events.some((e) => e.note.includes('failed') && e.note.includes('retry'))).toBe(true);
    });

    it('cancels the order on explicit cancellation (-1) and releases its reserved stock', async () => {
        const beforeA = s.variants.find((v) => v.id === 'var_a')!.stock;
        await payHereWebhook(payHereReq({ status_code: '-1' }), mockRes());
        expect(s.orders[0]!.status).toBe('CANCELLED');
        expect(s.variants.find((v) => v.id === 'var_a')!.stock).toBe(beforeA + 2); // qty 2 released
    });
});

describe('stripeWebhook — #16 failure handling', () => {
    const stripeReq = stripeRequest;

    it('does NOT cancel the order on payment_failed — leaves it open for retry', async () => {
        vi.mocked(constructWebhookEvent).mockReturnValue(stripeEvent({
            type: 'payment_intent.payment_failed',
            data: { object: { id: 'pi_123', last_payment_error: { message: 'card_declined' } } },
        }));

        await stripeWebhook(stripeReq(), mockRes());

        expect(s.orders[0]!.status).toBe('PENDING'); // critical: not CANCELLED
        expect(s.events.some((e) => e.note.includes('card_declined'))).toBe(true);
    });

    it('cancels the order on payment_intent.canceled and releases its reserved stock', async () => {
        const beforeA = s.variants.find((v) => v.id === 'var_a')!.stock;
        vi.mocked(constructWebhookEvent).mockReturnValue(stripeEvent({
            type: 'payment_intent.canceled',
            data: { object: { id: 'pi_123' } },
        }));

        await stripeWebhook(stripeReq(), mockRes());
        expect(s.orders[0]!.status).toBe('CANCELLED');
        expect(s.variants.find((v) => v.id === 'var_a')!.stock).toBe(beforeA + 2); // qty 2 released
    });

    it('confirms the order on payment_intent.succeeded', async () => {
        vi.mocked(constructWebhookEvent).mockReturnValue(stripeEvent({
            type: 'payment_intent.succeeded',
            data: { object: { id: 'pi_123', metadata: { orderId: 'order_1' } } },
        }));

        await stripeWebhook(stripeReq(), mockRes());
        expect(s.orders[0]!.status).toBe('PAID');
    });
});

// Final audit #9: a verified payment for an order that was already cancelled
// used to be acked and dropped — customer charged, stock back on sale, nobody
// told. It must leave a timeline entry and alert the merchant, exactly once.
describe('payment received for a closed order', () => {
    const stripeSucceeded = () => {
        vi.mocked(constructWebhookEvent).mockReturnValue(stripeEvent({
            id: 'evt_late', type: 'payment_intent.succeeded',
            data: { object: { id: 'pi_123', metadata: { orderId: 'order_1' } } },
        }));
    };

    it('reports a Stripe payment for a cancelled order without reopening it', async () => {
        s.orders[0]!.status = 'CANCELLED';
        stripeSucceeded();
        const res = mockRes();
        await stripeWebhook(stripeRequest(), res);

        expect(res.statusCode).toBe(200); // acked: retrying cannot fix this
        expect(s.orders[0]!.status).toBe('CANCELLED');
        expect(s.events).toHaveLength(1);
        expect(s.events[0]!.note).toMatch(/Payment received after the order was closed/);
        expect(sendPaymentForClosedOrderAlert).toHaveBeenCalledWith(expect.objectContaining({
            orderId: 'order_1', status: 'CANCELLED', gateway: 'Stripe', paymentRef: 'pi_123', total: 2500, currency: 'LKR',
        }));
        expect(sendOrderConfirmation).not.toHaveBeenCalled();
    });

    it('reports a PayHere payment for a cancelled order and still answers OK', async () => {
        s.orders[0]!.status = 'CANCELLED';
        const res = mockRes();
        await payHereWebhook(payHereReq(), res);

        expect(res.body).toBe('OK');
        expect(s.orders[0]!.status).toBe('CANCELLED');
        expect(sendPaymentForClosedOrderAlert).toHaveBeenCalledWith(expect.objectContaining({
            gateway: 'PayHere', paymentRef: 'ph_pay_1',
        }));
    });

    it('alerts only once when the gateway redelivers the same payment', async () => {
        s.orders[0]!.status = 'CANCELLED';
        stripeSucceeded();
        await stripeWebhook(stripeRequest(), mockRes());
        await stripeWebhook(stripeRequest(), mockRes());

        expect(s.events).toHaveLength(1);
        expect(sendPaymentForClosedOrderAlert).toHaveBeenCalledTimes(1);
    });

    it('does not alert for a duplicate delivery on an order that is already paid', async () => {
        s.orders[0]!.status = 'PAID';
        stripeSucceeded();
        await stripeWebhook(stripeRequest(), mockRes());
        expect(sendPaymentForClosedOrderAlert).not.toHaveBeenCalled();
    });
});

// Final audit #14: refunds, disputes and chargebacks raised at the gateway
// used to be ignored entirely. They are recorded and escalated, never applied
// automatically.
describe('gateway-side refunds, disputes and chargebacks', () => {
    const refunded = (fields: Record<string, unknown> = {}) => {
        vi.mocked(constructWebhookEvent).mockReturnValue(stripeEvent({
            id: 'evt_refund', type: 'charge.refunded',
            data: { object: { id: 'ch_1', payment_intent: 'pi_123', amount: 250000, amount_refunded: 250000, currency: 'lkr', ...fields } },
        }));
    };

    it('records a dashboard refund on a paid order and alerts the merchant without changing it', async () => {
        s.orders[0]!.status = 'PAID';
        const stockBefore = s.variants.find((v) => v.id === 'var_a')!.stock;
        refunded();
        const res = mockRes();
        await stripeWebhook(stripeRequest(), res);

        expect(res.statusCode).toBe(200);
        expect(s.orders[0]!.status).toBe('PAID'); // reconciled by a person, not here
        expect(s.variants.find((v) => v.id === 'var_a')!.stock).toBe(stockBefore);
        expect(s.events).toHaveLength(1);
        expect(s.events[0]!.note).toMatch(/refund \(Stripe, ref ch_1\): refunded in full/);
        expect(sendGatewayReversalAlert).toHaveBeenCalledWith(expect.objectContaining({
            orderId: 'order_1', kind: 'refund', gateway: 'Stripe', reference: 'ch_1',
        }));
    });

    it('describes a partial refund as partial', async () => {
        s.orders[0]!.status = 'SHIPPED';
        refunded({ amount_refunded: 50000 });
        await stripeWebhook(stripeRequest(), mockRes());
        expect(s.events[0]!.note).toMatch(/partially refunded \(500\.00 LKR\)/);
    });

    it('stays quiet when the refund was started from the admin console', async () => {
        s.orders[0]!.status = 'REFUNDED';
        refunded();
        await stripeWebhook(stripeRequest(), mockRes());
        expect(s.events).toHaveLength(0);
        expect(sendGatewayReversalAlert).not.toHaveBeenCalled();
    });

    it('reports each refund only once across redeliveries', async () => {
        s.orders[0]!.status = 'PAID';
        refunded();
        await stripeWebhook(stripeRequest(), mockRes());
        await stripeWebhook(stripeRequest(), mockRes());
        expect(s.events).toHaveLength(1);
        expect(sendGatewayReversalAlert).toHaveBeenCalledTimes(1);
    });

    it('escalates a Stripe dispute', async () => {
        s.orders[0]!.status = 'DELIVERED';
        vi.mocked(constructWebhookEvent).mockReturnValue(stripeEvent({
            id: 'evt_dispute', type: 'charge.dispute.created',
            data: { object: { id: 'dp_1', payment_intent: { id: 'pi_123' }, amount: 250000, currency: 'lkr', reason: 'fraudulent' } },
        }));
        await stripeWebhook(stripeRequest(), mockRes());

        expect(s.orders[0]!.status).toBe('DELIVERED');
        expect(sendGatewayReversalAlert).toHaveBeenCalledWith(expect.objectContaining({ kind: 'dispute', reference: 'dp_1' }));
        expect(s.events[0]!.note).toMatch(/fraudulent/);
    });

    it('ignores a refund for a payment that belongs to no order', async () => {
        refunded({ payment_intent: 'pi_someone_else' });
        const res = mockRes();
        await stripeWebhook(stripeRequest(), res);
        expect(res.statusCode).toBe(200);
        expect(sendGatewayReversalAlert).not.toHaveBeenCalled();
    });

    it('escalates a PayHere chargeback and still answers OK', async () => {
        s.orders[0]!.status = 'PAID';
        const res = mockRes();
        await payHereWebhook(payHereReq({ status_code: '-3' }), res);

        expect(res.body).toBe('OK');
        expect(s.orders[0]!.status).toBe('PAID');
        expect(sendGatewayReversalAlert).toHaveBeenCalledWith(expect.objectContaining({
            kind: 'chargeback', gateway: 'PayHere', reference: 'ph_pay_1',
        }));
    });
});
