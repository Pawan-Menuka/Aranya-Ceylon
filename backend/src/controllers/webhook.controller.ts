import type { Request, Response } from 'express';
import { constructWebhookEvent } from '../services/stripe.service.js';
import { verifyPayHereNotification } from '../services/payhere.service.js';
import { sendOrderConfirmation, sendNewOrderAdminNotification, sendPaymentForClosedOrderAlert, sendGatewayReversalAlert } from '../services/email.service.js';
import type { OrderStatus } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { outboxEnabled } from '../lib/outbox.js';
import { enqueueEmail } from '../services/email.service.js';
import type { JobLeaseHandle } from '../jobs/jobLease.js';

// ── Webhook event log (roadmap: replay/dispute debugging) ───────────
// Best-effort and outside any order transaction: a logging failure must never
// block a gateway's ack (Stripe/PayHere retry indefinitely without one) or
// roll back a payment that already succeeded.
async function logWebhookEvent(params: {
    gateway: string;
    eventType: string;
    eventId?: string | null;
    orderId?: string | null;
    payload: unknown;
}) {
    try {
        await prisma.webhookEvent.create({
            data: {
                gateway: params.gateway,
                eventType: params.eventType,
                eventId: params.eventId ?? null,
                orderId: params.orderId ?? null,
                payload: params.payload as object,
            },
        });
    } catch (err) {
        console.error('⚠ Failed to log webhook event (processing continues):', err);
    }
}

// ── Shared ACID transaction ────────────────────────────────────────
// Called by both Stripe and PayHere handlers after payment is confirmed.
// Idempotent and concurrency-safe: the PENDING→PAID flip is a conditional
// updateMany INSIDE the transaction, so two concurrent webhook deliveries
// (Stripe retries!) can never both process the same payment twice (e.g.
// double-decrementing gift-component stock, or double-counting a coupon).
// Regular-item stock isn't touched here at all — it's reserved at checkout-
// intent creation instead (see checkout.controller.ts).
const CONFIRM_PAYMENT_TX_TIMEOUT_MS = 20_000;

export async function confirmOrderPaid(orderId: string, paymentRef: string, gateway: string) {
    // The transaction returns the data needed for the confirmation email — but
    // ONLY when this delivery is the one that flipped PENDING→PAID, so retries
    // don't re-send. Email is dispatched AFTER commit (a side effect must never
    // hold a DB transaction open or roll it back).
    const confirmation = await prisma.$transaction(async (tx) => {
        // 1. Claim the order atomically: only the delivery that flips
        //    PENDING→PAID proceeds. A second/concurrent delivery sees
        //    count === 0 and bails — true idempotency (#3).
        const claimed = await tx.order.updateMany({
            where: { id: orderId, status: 'PENDING' },
            data: { status: 'PAID' },
        });
        if (claimed.count === 0) return null; // already processed or unknown order

        const order = await tx.order.findUnique({
            where: { id: orderId },
            include: { items: true, user: { select: { email: true } } },
        });
        if (!order) return null;

        // 2. Log order event for the timeline shown in /account/orders.
        // Regular-item stock is NOT decremented here — it was already
        // reserved atomically at checkout-intent creation (roadmap: stock
        // reservation at checkout; see checkout.controller.ts), which closes
        // the race this used to only detect-and-flag after the customer had
        // already paid. Cancelling a PENDING order releases that reservation
        // — see cancelOrderAndReleaseStock below.
        await tx.orderEvent.create({
            data: {
                orderId,
                status: 'PAID',
                note: `Payment confirmed via ${gateway}. Ref: ${paymentRef}`,
            },
        });

        // 3. Gift-box orders also decrement each listed component's real
        // stock (remaining-surfaces audit #11) — previously only the gift
        // box's own (deliberately high, synthetic) Variant stock moved, so a
        // component could sell out on its own product page while a box
        // containing it kept selling indefinitely. `GiftSet.contents` has no
        // direct FK (it's product names), so resolution is best-effort: match
        // by exact product name, then by the box's `jar` weight (seed-gifts.ts
        // packs exactly one jar-sized portion of each component per box) and
        // the order's market. An unresolvable component is logged for manual
        // review, never blocks the order.
        // Every query here is a network round trip, and an interactive
        // transaction runs them one at a time on its connection (so the old
        // Promise.all bought nothing). Three lookups per component pushed a
        // big gift order past the transaction timeout, rolling the payment
        // back on every webhook retry (pre-production audit #33). The
        // catalogue is now read in four batched queries; only the conditional
        // stock decrements remain per component, because each must stay atomic.
        const giftIssues: string[] = [];
        const productIds = [...new Set(order.items.map((item) => item.productId))];
        const giftProducts = (await tx.product.findMany({
            where: { id: { in: productIds }, slug: { startsWith: 'gift-' } },
            select: { id: true, slug: true },
        })).filter((p) => p.slug.startsWith('gift-'));

        if (giftProducts.length > 0) {
            const giftSets = await tx.giftSet.findMany({
                where: { slug: { in: giftProducts.map((p) => p.slug.slice('gift-'.length)) } },
            });
            const giftSetBySlug = new Map(giftSets.map((g) => [g.slug, g]));
            const componentNames = [...new Set(giftSets.flatMap((g) => g.contents))];
            const components = await tx.product.findMany({
                where: { name: { in: componentNames } },
                select: { id: true, name: true },
            });
            const componentByName = new Map<string, string>();
            for (const c of components) if (!componentByName.has(c.name)) componentByName.set(c.name, c.id);
            const variants = await tx.variant.findMany({
                where: { productId: { in: [...componentByName.values()] }, market: { in: [order.market, 'BOTH'] } },
                select: { id: true, productId: true, weight: true, market: true },
            });
            // Prefer a variant for the order's own market over a BOTH one.
            const findVariant = (productId: string, grams: number) =>
                variants.find((v) => v.productId === productId && v.weight === grams && v.market === order.market) ??
                variants.find((v) => v.productId === productId && v.weight === grams);
            const giftSlugByProductId = new Map(giftProducts.map((p) => [p.id, p.slug.slice('gift-'.length)]));

            for (const item of order.items) {
                const slug = giftSlugByProductId.get(item.productId);
                const giftSet = slug ? giftSetBySlug.get(slug) : undefined;
                if (!giftSet) continue;

                const jarGrams = parseInt(giftSet.jar, 10) || 50;
                for (const name of giftSet.contents) {
                    const componentId = componentByName.get(name);
                    if (!componentId) { giftIssues.push(`${name}: no matching product`); continue; }

                    const variant = findVariant(componentId, jarGrams);
                    if (!variant) { giftIssues.push(`${name}: no ${jarGrams}g variant for ${order.market}`); continue; }

                    const dec = await tx.variant.updateMany({
                        where: { id: variant.id, stock: { gte: item.quantity } },
                        data: { stock: { decrement: item.quantity } },
                    });
                    if (dec.count === 0) giftIssues.push(`${name}: insufficient stock`);
                }
            }
        }
        if (giftIssues.length > 0) {
            await tx.orderEvent.create({
                data: {
                    orderId,
                    status: 'PAID',
                    note: `⚠ Gift-set component stock could not be fully decremented: ${giftIssues.join('; ')}. Needs manual review.`,
                },
            });
            console.error(`⚠ Order ${orderId} gift-component stock issues: ${giftIssues.join('; ')}`);
        }

        // 4. Coupon usage (#5) is no longer counted here — it's reserved
        // atomically at checkout-intent creation instead (checkout.controller.ts),
        // the same way stock is, so a "single-use" coupon can't be redeemed
        // via several PENDING orders created before any of them is paid.
        // Payment confirmation just leaves that already-claimed count alone.

        // 5. Clear the source cart so the customer starts fresh. Keyed by the
        //    order's cartId so it works for guest carts too, not just users.
        if (order.cartId) {
            await tx.cartItem.deleteMany({ where: { cartId: order.cartId } });
        }

        if (outboxEnabled()) {
            const common = { orderId, total: Number(order.total), currency: order.currency, market: order.market };
            const recipient = order.user?.email ?? order.guestEmail;
            if (recipient) await enqueueEmail(tx, `paid:${orderId}:customer`, () => sendOrderConfirmation({ ...common, to: recipient }));
            await enqueueEmail(tx, `paid:${orderId}:merchant`, () => sendNewOrderAdminNotification({ ...common, itemCount: order.items.length }));
        }

        // 6. Hand back what the confirmation email needs. Recipient is the
        //    account email, or the guest email for guest checkout (#17).
        return {
            to: order.user?.email ?? order.guestEmail ?? null,
            total: Number(order.total),
            currency: order.currency as string,
            market: order.market as string,
            itemCount: order.items.length,
        };
    }, {
        // Prisma's 5 s default is too tight for a large gift order on a distant
        // database; a rollback here leaves a paid order PENDING (audit #33).
        timeout: CONFIRM_PAYMENT_TX_TIMEOUT_MS,
        maxWait: 5_000,
    });

    // Only log the transition on the FIRST flip — the transaction returns null
    // for an already-processed (or unknown) order, so logging unconditionally
    // claimed "marked PAID" on every duplicate webhook delivery (BUG-25).
    if (confirmation && !outboxEnabled()) {
        console.log(`✅ Order ${orderId} marked PAID via ${gateway}`);

        // Merchant-facing "you made a sale" alert — sent once (first PAID flip
        // only), regardless of whether the customer's own confirmation email
        // below has an address to go to.
        sendNewOrderAdminNotification({
            orderId,
            total: confirmation.total,
            currency: confirmation.currency,
            market: confirmation.market,
            itemCount: confirmation.itemCount,
        }).catch((err) =>
            console.error(`✉ Admin new-order notification failed for ${orderId}:`, err),
        );
    }

    // Order confirmation — sent once (first PAID flip only) and after commit,
    // so a slow/failed send never blocks the webhook ack or rolls back payment.
    if (confirmation?.to && !outboxEnabled()) {
        await sendOrderConfirmation({
            to: confirmation.to,
            orderId,
            total: confirmation.total,
            currency: confirmation.currency,
            market: confirmation.market,
        }).catch((err) =>
            console.error(`✉ Order confirmation email failed for ${orderId}:`, err),
        );
    }
}

// ── A verified payment landed on an order that is no longer open ────
// confirmOrderPaid only acts on PENDING orders, so a payment for an order
// that was already cancelled (stale sweep, superseded checkout, PayHere
// cancel, admin) or refunded used to be acked and dropped: the customer was
// charged, the stock was back on sale, and nobody was told. Cancelling a
// Stripe order now closes its PaymentIntent first (pending-order.service.ts),
// but PayHere has no cancel API and a race is always possible — so the money
// is recorded on the order's timeline and the merchant is alerted to refund
// or reinstate it. Reported once per order: gateways retry deliveries.
const CLOSED_ORDER_PAYMENT_NOTE = 'Payment received after the order was closed';
const CLOSED_ORDER_STATUSES = ['CANCELLED', 'REFUNDED'];

async function reportPaymentForClosedOrder(
    order: { id: string; status: string; total: unknown; currency: string },
    paymentRef: string,
    gateway: string,
) {
    const reported = await prisma.orderEvent.findFirst({
        where: { orderId: order.id, note: { startsWith: CLOSED_ORDER_PAYMENT_NOTE } },
        select: { id: true },
    });
    if (reported) return;

    await prisma.orderEvent.create({
        data: {
            orderId: order.id,
            status: order.status as OrderStatus,
            note: `${CLOSED_ORDER_PAYMENT_NOTE} (${gateway}, ref ${paymentRef}). The customer has been charged — refund or reinstate this order manually.`,
        },
    });
    console.error(`⚠ Order ${order.id} is ${order.status} but a ${gateway} payment was received. Needs manual review.`);

    await sendPaymentForClosedOrderAlert({
        orderId: order.id,
        status: order.status,
        total: Number(order.total),
        currency: order.currency,
        gateway,
        paymentRef,
    }).catch((err) =>
        console.error(`✉ Closed-order payment alert failed for ${order.id}:`, err),
    );
}

// ── Money was taken back at the gateway, outside the admin console ──
// A refund issued from the Stripe dashboard, a dispute, or a PayHere
// chargeback used to be ignored: the order stayed PAID/SHIPPED, its stock was
// never returned, and nobody knew. These are not resolved automatically — a
// dispute can be won, a refund can be partial, the goods may already have
// shipped — so the event is put on the order's timeline and the merchant is
// alerted to reconcile it. Reported once per gateway reference.
type ReversalKind = 'refund' | 'dispute' | 'chargeback';
const REVERSAL_NOTE = 'Gateway reported a';

async function reportGatewayReversal(
    order: { id: string; status: string; total: unknown; currency: string } | null,
    reversal: { gateway: string; kind: ReversalKind; reference: string; detail: string },
) {
    if (!order) return; // unrelated to any order we know
    // A refund the admin console started is already recorded as REFUNDED and
    // restocked by refundOrder — Stripe confirming it is not news.
    if (reversal.kind === 'refund' && order.status === 'REFUNDED') return;

    const marker = `${REVERSAL_NOTE} ${reversal.kind} (${reversal.gateway}, ref ${reversal.reference})`;
    const reported = await prisma.orderEvent.findFirst({
        where: { orderId: order.id, note: { startsWith: marker } },
        select: { id: true },
    });
    if (reported) return;

    await prisma.orderEvent.create({
        data: {
            orderId: order.id,
            status: order.status as OrderStatus,
            note: `${marker}: ${reversal.detail}. The order is still ${order.status} and its stock has not been returned — reconcile it manually.`,
        },
    });
    console.error(`⚠ Order ${order.id}: ${reversal.gateway} ${reversal.kind} (${reversal.reference}). Needs manual review.`);

    await sendGatewayReversalAlert({
        orderId: order.id,
        status: order.status,
        total: Number(order.total),
        currency: order.currency,
        ...reversal,
    }).catch((err) =>
        console.error(`✉ Gateway ${reversal.kind} alert failed for ${order.id}:`, err),
    );
}

// Stripe reports the intent either as an id or as an expanded object.
function intentId(value: string | { id: string } | null | undefined): string | null {
    if (!value) return null;
    return typeof value === 'string' ? value : value.id;
}

// Smallest-unit amount → "25.00 USD", tolerant of a sparse event payload.
function stripeMoney(amount: number | null | undefined, currency: string | null | undefined): string {
    return `${((amount ?? 0) / 100).toFixed(2)} ${(currency ?? '').toUpperCase()}`.trim();
}

async function orderForIntent(paymentIntentId: string | null) {
    return paymentIntentId ? prisma.order.findUnique({ where: { paymentIntentId } }) : null;
}

// ── Cancel a PENDING order and release its reserved stock ───────────
// Stock for a regular line item is reserved (decremented) at checkout-intent
// creation, not at payment time — see checkout.controller.ts. If the order
// never gets paid (explicit gateway cancellation, a newer checkout attempt
// for the same basket, or the stale-order cron sweep — callers go through
// pending-order.service.ts), that reservation must be released back to real stock,
// or it's gone forever. Idempotent and concurrency-safe the same way
// confirmOrderPaid is: the PENDING→CANCELLED flip is a conditional
// updateMany, so calling this twice (or racing a late successful payment)
// can never release stock twice or cancel an order that just got paid.
export async function cancelOrderAndReleaseStock(orderId: string, note: string, lease?: JobLeaseHandle) {
    await prisma.$transaction(async (tx) => {
        await lease?.assertOwned(tx);
        const claimed = await tx.order.updateMany({
            where: { id: orderId, status: 'PENDING' },
            data: { status: 'CANCELLED' },
        });
        if (claimed.count === 0) return; // already paid, already cancelled, or unknown order

        const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true } });
        if (!order) return;

        // Release every line concurrently (N+1 fix, perf audit #7) — same
        // independent-per-item shape as the refund flow's stock restore
        // (order.admin.controller.ts), which already uses this pattern.
        await Promise.all(
            order.items.map((item) =>
                tx.variant.update({
                    where: { id: item.variantId },
                    data: { stock: { increment: item.quantity } },
                }),
            ),
        );

        // Release the coupon-usage reservation claimed at checkout-intent
        // creation, the same way stock is released above — otherwise a
        // cancelled/never-paid order would permanently burn one use of a
        // limited coupon (mirrors the refund decrement, order.admin.controller.ts #27).
        if (order.couponId) {
            await tx.coupon.update({
                where: { id: order.couponId },
                data: { usageCount: { decrement: 1 } },
            });
        }

        await tx.orderEvent.create({ data: { orderId, status: 'CANCELLED', note } });
    });
}

// ── Stripe webhook ─────────────────────────────────────────────────
// Handles international market payments (USD).
// express.raw() must be used on this route — see webhook.routes.ts
// What a succeeded Stripe PaymentIntent needs for settlement.
export interface SucceededStripeIntent {
    id: string;
    amount_received: number;
    currency: string | null | undefined;
}
export type StripeSettlement = 'confirmed' | 'closed' | 'mismatch';

// Bind a succeeded intent to the order and price recorded at checkout, then
// confirm the order. The webhook and the stale-order sweep (which recovers a
// payment whose webhook never arrived — pre-production audit #28) both settle
// through here, so the two paths can never apply different checks.
// confirmOrderPaid is idempotent: whichever path runs second is a no-op.
export async function settleSucceededStripeIntent(
    order: { id: string; status: OrderStatus; paymentIntentId: string | null; total: unknown; currency: string },
    pi: SucceededStripeIntent,
): Promise<StripeSettlement> {
    const expectedAmount = Math.round(Number(order.total) * 100);
    if (order.paymentIntentId !== pi.id ||
        !Number.isSafeInteger(expectedAmount) || expectedAmount <= 0 ||
        pi.amount_received !== expectedAmount ||
        pi.currency?.toUpperCase() !== order.currency) {
        return 'mismatch';
    }
    if (CLOSED_ORDER_STATUSES.includes(order.status)) {
        await reportPaymentForClosedOrder(order, pi.id, 'Stripe');
        return 'closed';
    }
    await confirmOrderPaid(order.id, pi.id, 'Stripe');
    return 'confirmed';
}

export async function stripeWebhook(req: Request, res: Response) {
    const signature = req.headers['stripe-signature'] as string;

    if (!signature) {
        return res.status(400).json({ error: 'Missing stripe-signature header' });
    }

    let event;
    try {
        event = constructWebhookEvent(req.body as Buffer, signature);
    } catch {
        return res.status(400).json({ error: 'Webhook signature verification failed' });
    }

    // Log the verified delivery verbatim before acting on it, so a "the
    // payment disappeared" dispute can be replayed from what Stripe actually
    // sent rather than reconstructed from OrderEvent's summary notes.
    const stripeOrderId = event.type.startsWith('payment_intent.')
        ? (event.data.object as { metadata?: { orderId?: string } }).metadata?.orderId ?? null
        : null;
    await logWebhookEvent({
        gateway: 'Stripe',
        eventType: event.type,
        eventId: event.id,
        orderId: stripeOrderId,
        payload: event,
    });

    switch (event.type) {
        case 'payment_intent.succeeded': {
            const pi = event.data.object;
            const orderId = pi.metadata?.orderId;
            // Bind a signed event to the intent and price recorded at checkout,
            // just as the PayHere path validates its amount and currency.
            const order = await prisma.order.findUnique({
                where: orderId ? { id: orderId } : { paymentIntentId: pi.id },
            });
            if (!order) break; // Unrelated payment on the same Stripe account.
            if (!order.paymentIntentId && order.status === 'PENDING') {
                // Stripe can deliver before checkout persists the intent ID.
                // Ask it to retry rather than lose a legitimately paid order.
                return res.status(503).json({ error: 'Payment intent is not recorded yet' });
            }
            if (await settleSucceededStripeIntent(order, pi) === 'mismatch') {
                return res.status(400).json({ error: 'Payment does not match the recorded order' });
            }
            break;
        }
        case 'payment_intent.payment_failed': {
            // Do NOT cancel (#16): the same PaymentIntent can be retried with
            // another card. Record the attempt and leave the order PENDING —
            // the stale-order cron sweep is the real cancellation path.
            const pi = event.data.object;
            const reason = pi.last_payment_error?.message ?? 'unknown reason';
            const order = await prisma.order.findUnique({
                where: { paymentIntentId: pi.id },
                select: { id: true },
            });
            if (order) {
                await prisma.orderEvent.create({
                    data: {
                        orderId: order.id,
                        status: 'PENDING',
                        note: `Payment attempt failed via Stripe (${reason}). Order left open for retry.`,
                    },
                });
            }
            break;
        }
        case 'payment_intent.canceled': {
            // Explicit cancellation (e.g. PI abandoned/expired) — cancel if
            // open and release the stock reserved at checkout-intent time.
            const pi = event.data.object;
            const order = await prisma.order.findUnique({
                where: { paymentIntentId: pi.id },
                select: { id: true },
            });
            if (order) {
                await cancelOrderAndReleaseStock(order.id, 'Cancelled via Stripe payment_intent.canceled.');
            }
            break;
        }
        case 'charge.refunded': {
            const charge = event.data.object;
            const order = await orderForIntent(intentId(charge.payment_intent));
            if (!order) break; // a charge unrelated to any order here
            const full = charge.amount_refunded >= charge.amount;
            await reportGatewayReversal(order, {
                gateway: 'Stripe', kind: 'refund', reference: charge.id,
                detail: `${full ? 'refunded in full' : 'partially refunded'} (${stripeMoney(charge.amount_refunded, charge.currency)})`,
            });
            break;
        }
        case 'charge.dispute.created': {
            const dispute = event.data.object;
            const order = await orderForIntent(intentId(dispute.payment_intent));
            if (!order) break;
            await reportGatewayReversal(order, {
                gateway: 'Stripe', kind: 'dispute', reference: dispute.id,
                detail: `the customer's bank opened a dispute (${dispute.reason ?? 'no reason given'}) for ${stripeMoney(dispute.amount, dispute.currency)} — respond in the Stripe dashboard before its deadline`,
            });
            break;
        }
        default:
            break;
    }

    // Always return 200 immediately — Stripe retries if it doesn't get 200
    return res.json({ received: true });
}

// ── PayHere webhook ────────────────────────────────────────────────
// Handles local market payments (LKR).
// PayHere sends a form-encoded POST to notify_url after payment.
// Must respond with plain "OK" — not JSON.
export async function payHereWebhook(req: Request, res: Response) {
    const {
        merchant_id,
        order_id,
        payment_id,
        payhere_amount,
        payhere_currency,
        status_code,
        md5sig,
    } = req.body;

    // Verify the notification hash before touching the database
    const isValid = verifyPayHereNotification({
        merchantId: merchant_id,
        orderId: order_id,
        payhereAmount: payhere_amount,
        payhereCurrency: payhere_currency,
        statusCode: status_code,
        md5sig,
    });

    if (!isValid) {
        console.error('❌ PayHere webhook: invalid hash', { order_id });
        return res.status(400).send('Invalid signature');
    }

    // Defense-in-depth: confirm this notification targets OUR merchant
    // account, not just a validly-signed message for someone else (#15).
    if (merchant_id !== process.env.PAYHERE_MERCHANT_ID) {
        console.error('❌ PayHere webhook: merchant_id mismatch', { order_id });
        return res.status(400).send('Merchant mismatch');
    }

    // Log the verified notification verbatim — same replay/dispute purpose as
    // the Stripe log above. PayHere has no native delivery id.
    await logWebhookEvent({
        gateway: 'PayHere',
        eventType: status_code,
        eventId: payment_id ?? null,
        orderId: order_id ?? null,
        payload: req.body,
    });

    // PayHere status codes:
    // 2  = successful payment
    // 0  = pending
    // -1 = cancelled
    // -2 = failed
    // -3 = chargedback
    if (status_code === '2') {
        const order = await prisma.order.findUnique({ where: { id: order_id } });
        if (!order) {
            // Ack so PayHere stops retrying — there's nothing for us to confirm.
            console.error('❌ PayHere webhook: unknown order', { order_id });
            return res.send('OK');
        }

        // Verify the amount + currency PayHere charged match what we recorded
        // at checkout (#15). order.total is the grand total actually charged.
        const expectedAmount = Number(order.total).toFixed(2);
        if (payhere_amount !== expectedAmount || payhere_currency !== order.currency) {
            console.error('❌ PayHere webhook: amount/currency mismatch', {
                order_id,
                expectedAmount, received: payhere_amount,
                expectedCurrency: order.currency, receivedCurrency: payhere_currency,
            });
            return res.status(400).send('Amount mismatch');
        }

        if (CLOSED_ORDER_STATUSES.includes(order.status)) {
            await reportPaymentForClosedOrder(order, payment_id, 'PayHere');
            return res.send('OK');
        }

        await confirmOrderPaid(order_id, payment_id, 'PayHere');
    } else if (status_code === '-1') {
        // Customer explicitly cancelled — cancel the order if still open and
        // release the stock reserved at checkout-intent time.
        await cancelOrderAndReleaseStock(order_id, 'Cancelled via PayHere (customer cancelled).');
        console.log(`❌ PayHere payment cancelled for order ${order_id}`);
    } else if (status_code === '-2') {
        // Payment failed — leave PENDING so the customer can retry (#16).
        const order = await prisma.order.findUnique({
            where: { id: order_id },
            select: { id: true },
        });
        if (order) {
            await prisma.orderEvent.create({
                data: {
                    orderId: order.id,
                    status: 'PENDING',
                    note: 'Payment attempt failed via PayHere. Order left open for retry.',
                },
            });
        }
        console.log(`⚠ PayHere payment failed for order ${order_id} — left PENDING for retry`);
    } else if (status_code === '-3') {
        // Chargeback: the customer's bank reversed a payment we already
        // confirmed. Never reverse the order automatically — flag it.
        const order = await prisma.order.findUnique({ where: { id: order_id } });
        await reportGatewayReversal(order, {
            gateway: 'PayHere', kind: 'chargeback', reference: String(payment_id ?? order_id),
            detail: `the payment of ${payhere_amount} ${payhere_currency} was charged back`,
        });
    }

    // PayHere REQUIRES plain text "OK" — not JSON
    return res.send('OK');
}
