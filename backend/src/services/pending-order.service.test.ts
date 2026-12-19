/**
 * Tests for releasing unpaid orders (final audit #3 / #9): an order's Stripe
 * PaymentIntent is closed BEFORE its stock is released, an order whose payment
 * is settling is never cancelled, and a newer checkout attempt supersedes the
 * earlier unpaid orders for the same basket.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const store = vi.hoisted(() => ({
    openOrders: [] as Array<{ id: string; paymentIntentId: string | null }>,
    lastWhere: null as unknown,
    fullOrder: null as null | Record<string, unknown>,
}));

vi.mock('../lib/prisma.js', () => ({
    prisma: {
        order: {
            findMany: async ({ where }: { where: unknown }) => { store.lastWhere = where; return store.openOrders; },
            findUnique: vi.fn(async () => store.fullOrder),
        },
    },
}));
vi.mock('./stripe.service.js', () => ({
    stripe: { paymentIntents: { retrieve: vi.fn(), cancel: vi.fn() } },
}));
vi.mock('../controllers/webhook.controller.js', () => ({
    cancelOrderAndReleaseStock: vi.fn(async () => {}),
    settleSucceededStripeIntent: vi.fn(async () => 'confirmed'),
}));

import { cancelPendingOrder, supersedePendingOrders, pendingOrderTtlMs, isPastForceCancelAge } from './pending-order.service.js';
import { stripe } from './stripe.service.js';
import { cancelOrderAndReleaseStock, settleSucceededStripeIntent } from '../controllers/webhook.controller.js';

const retrieve = vi.mocked(stripe.paymentIntents.retrieve);
const cancel = vi.mocked(stripe.paymentIntents.cancel);
const intentWithStatus = (status: string) => ({ status }) as unknown as Awaited<ReturnType<typeof stripe.paymentIntents.retrieve>>;

beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    store.openOrders = [];
    store.fullOrder = { id: 'o1', status: 'PENDING', paymentIntentId: 'pi_1', total: '33.99', currency: 'USD' };
});
afterEach(() => vi.unstubAllEnvs());

describe('cancelPendingOrder', () => {
    it('cancels a stub-mode / PayHere order directly, without calling Stripe', async () => {
        expect(await cancelPendingOrder({ id: 'o1', paymentIntentId: null }, 'note')).toBe(true);
        expect(retrieve).not.toHaveBeenCalled();
        expect(cancelOrderAndReleaseStock).toHaveBeenCalledWith('o1', 'note', undefined);
    });

    it('closes the Stripe intent before releasing the order in live mode', async () => {
        vi.stubEnv('PAYMENTS_MODE', 'live');
        retrieve.mockResolvedValue(intentWithStatus('requires_payment_method'));
        expect(await cancelPendingOrder({ id: 'o1', paymentIntentId: 'pi_1' }, 'note')).toBe(true);
        expect(cancel).toHaveBeenCalledWith('pi_1');
        expect(cancel.mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(cancelOrderAndReleaseStock).mock.invocationCallOrder[0]!);
    });

    it.each(['processing', 'requires_capture'])('leaves the order open while its payment is %s', async (status) => {
        vi.stubEnv('PAYMENTS_MODE', 'live');
        retrieve.mockResolvedValue(intentWithStatus(status));
        expect(await cancelPendingOrder({ id: 'o1', paymentIntentId: 'pi_1' }, 'note', { force: true })).toBe(false);
        expect(cancel).not.toHaveBeenCalled();
        expect(cancelOrderAndReleaseStock).not.toHaveBeenCalled();
    });

    // Pre-production audit #28 (B2): a payment that succeeded at Stripe but whose
    // webhook never arrived used to be skipped as "settling" on every sweep, so
    // the customer was charged and the order stayed PENDING for ever. The sweep
    // now confirms it through the same checks the webhook applies.
    it('confirms an order whose payment succeeded but whose webhook never arrived', async () => {
        vi.stubEnv('PAYMENTS_MODE', 'live');
        const intent = { status: 'succeeded', id: 'pi_1', amount_received: 3399, currency: 'usd' };
        retrieve.mockResolvedValue(intent as unknown as Awaited<ReturnType<typeof stripe.paymentIntents.retrieve>>);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        expect(await cancelPendingOrder({ id: 'o1', paymentIntentId: 'pi_1' }, 'note', { force: true })).toBe(false);

        expect(settleSucceededStripeIntent).toHaveBeenCalledWith(store.fullOrder, intent);
        expect(cancel).not.toHaveBeenCalled();
        expect(cancelOrderAndReleaseStock).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('o1'));
        warn.mockRestore();
    });

    it('never cancels a succeeded payment, even when confirming it fails', async () => {
        vi.stubEnv('PAYMENTS_MODE', 'live');
        retrieve.mockResolvedValue(intentWithStatus('succeeded'));
        vi.mocked(settleSucceededStripeIntent).mockRejectedValueOnce(new Error('db down'));
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});

        expect(await cancelPendingOrder({ id: 'o1', paymentIntentId: 'pi_1' }, 'note', { force: true })).toBe(false);

        expect(cancel).not.toHaveBeenCalled();
        expect(cancelOrderAndReleaseStock).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalled();
        error.mockRestore();
    });

    it('raises an alarm, and does not confirm, when the succeeded payment does not match the order', async () => {
        vi.stubEnv('PAYMENTS_MODE', 'live');
        retrieve.mockResolvedValue(intentWithStatus('succeeded'));
        vi.mocked(settleSucceededStripeIntent).mockResolvedValueOnce('mismatch');
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});

        expect(await cancelPendingOrder({ id: 'o1', paymentIntentId: 'pi_1' }, 'note', { force: true })).toBe(false);

        expect(cancelOrderAndReleaseStock).not.toHaveBeenCalled();
        expect(error).toHaveBeenCalledWith(expect.stringContaining('o1'));
        error.mockRestore();
    });

    it('releases an order whose intent Stripe already cancelled', async () => {
        vi.stubEnv('PAYMENTS_MODE', 'live');
        retrieve.mockResolvedValue(intentWithStatus('canceled'));
        expect(await cancelPendingOrder({ id: 'o1', paymentIntentId: 'pi_1' }, 'note')).toBe(true);
        expect(cancel).not.toHaveBeenCalled();
    });

    it('keeps the order when Stripe cannot be reached, unless forced', async () => {
        vi.stubEnv('PAYMENTS_MODE', 'live');
        retrieve.mockRejectedValue(new Error('network'));
        expect(await cancelPendingOrder({ id: 'o1', paymentIntentId: 'pi_1' }, 'note')).toBe(false);
        expect(cancelOrderAndReleaseStock).not.toHaveBeenCalled();

        expect(await cancelPendingOrder({ id: 'o1', paymentIntentId: 'pi_1' }, 'note', { force: true })).toBe(true);
        expect(cancelOrderAndReleaseStock).toHaveBeenCalledTimes(1);
    });
});

describe('supersedePendingOrders', () => {
    it('releases every open order for the cart and reports how many', async () => {
        store.openOrders = [{ id: 'o1', paymentIntentId: null }, { id: 'o2', paymentIntentId: null }];
        expect(await supersedePendingOrders('cart_1')).toBe(2);
        expect(store.lastWhere).toEqual({ cartId: 'cart_1', status: 'PENDING' });
        expect(cancelOrderAndReleaseStock).toHaveBeenCalledTimes(2);
    });

    it('does not count an order left open because its payment is settling', async () => {
        vi.stubEnv('PAYMENTS_MODE', 'live');
        store.openOrders = [{ id: 'o1', paymentIntentId: 'pi_1' }];
        retrieve.mockResolvedValue(intentWithStatus('processing'));
        expect(await supersedePendingOrders('cart_1')).toBe(0);
    });
});

describe('reservation window', () => {
    it('defaults to 60 minutes and ignores unusable values', () => {
        expect(pendingOrderTtlMs()).toBe(60 * 60_000);
        vi.stubEnv('PENDING_ORDER_TTL_MINUTES', '30');
        expect(pendingOrderTtlMs()).toBe(30 * 60_000);
        vi.stubEnv('PENDING_ORDER_TTL_MINUTES', '1');
        expect(pendingOrderTtlMs()).toBe(60 * 60_000);
        vi.stubEnv('PENDING_ORDER_TTL_MINUTES', 'soon');
        expect(pendingOrderTtlMs()).toBe(60 * 60_000);
    });

    it('forces cancellation only after a full day', () => {
        expect(isPastForceCancelAge(new Date(Date.now() - 2 * 60 * 60 * 1000))).toBe(false);
        expect(isPastForceCancelAge(new Date(Date.now() - 25 * 60 * 60 * 1000))).toBe(true);
    });
});
