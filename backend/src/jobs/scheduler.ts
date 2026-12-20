import cron from 'node-cron';
import { prisma } from '../lib/prisma.js';
import { sendLowStockAlert, sendAbandonedCartEmail } from '../services/email.service.js';
import { revalidateFrontend } from '../lib/revalidate.js';
import { cancelPendingOrder, isPastForceCancelAge, pendingOrderTtlMs } from '../services/pending-order.service.js';
import { outboxEnabled } from '../lib/outbox.js';
import { distributedJobsEnabled } from './jobLease.js';
import { startLeasedJobs, runBoundedLowStock, runBoundedAbandonedCarts, runBoundedRetention } from './leasedScheduler.js';

// --- Job 1: Publish scheduled blog posts ---
// Runs every minute. Checks for posts where scheduledAt <= now
// and status is still SCHEDULED, then publishes them.
export function startScheduledPostsJob() {
    cron.schedule('* * * * *', async () => {
        try {
            const due = await prisma.blog.findMany({
                where: {
                    status: 'SCHEDULED',
                    scheduledAt: { lte: new Date() },
                },
            });

            if (due.length === 0) return;

            const publications = await Promise.allSettled(
                due.map((blog) =>
                    prisma.blog.update({
                        where: { id: blog.id },
                        data: { status: 'PUBLISHED', publishedAt: new Date() },
                    }),
                ),
            );

            const published = due.filter((_blog, index) => publications[index]!.status === 'fulfilled');

            // P3-4: revalidate each newly published post so it appears immediately
            // Match the endpoint's 32-path batch bound, leaving room for the
            // shared home/list/search dependencies in every batch.
            for (let offset = 0; offset < published.length; offset += 29) {
                await revalidateFrontend(['/', '/journal', '/search', ...published.slice(offset, offset + 29).map(blog => `/journal/${blog.slug}`)]);
            }

            const failure = publications.find(result => result.status === 'rejected');
            if (failure?.status === 'rejected') throw failure.reason;

            console.log(`📝 Published ${due.length} scheduled blog post(s)`);
        } catch (err) {
            console.error('[CRON] Scheduled posts job failed:', err);
        }
    }, { noOverlap: true });
}

// --- Job 2: Expire guest carts ---
// Runs every hour. Deletes guest carts older than 30 days
// to keep the Cart table clean.
export function startCartExpiryJob() {
    cron.schedule('0 * * * *', async () => {
        try {
            const { count } = await prisma.cart.deleteMany({
                where: {
                    userId: null,     // Guest carts only
                    expiresAt: { lte: new Date() },
                },
            });

            if (count > 0) console.log(`🗑️  Expired ${count} guest cart(s)`);
        } catch (err) {
            console.error('[CRON] Cart expiry job failed:', err);
        }
    }, { noOverlap: true });
}

// --- Job 3: Low stock alert ---
// Runs once a day at 8am. Emails admin if any variant
// is below the LOW_STOCK_THRESHOLD.

// Extracted from the cron callback so the targeting/sending logic is
// directly unit-testable without faking node-cron (same reasoning as
// runAbandonedCartRecovery below).
export async function runLowStockAlert(): Promise<number> {
    if (outboxEnabled()) return runBoundedLowStock();
    const threshold = Number(process.env.LOW_STOCK_THRESHOLD ?? 10);

    const lowStock = await prisma.variant.findMany({
        where: { stock: { lte: threshold, gt: 0 } },
        include: { product: { select: { name: true } } },
    });

    if (lowStock.length === 0) return 0;

    await sendLowStockAlert(
        lowStock.map((v) => ({
            name: v.product.name,
            sku: v.sku,
            stock: v.stock,
        })),
    );

    return lowStock.length;
}

export function startLowStockAlertJob() {
    cron.schedule('0 8 * * *', async () => {
        try {
            const count = await runLowStockAlert();
            if (count > 0) console.log(`📦 Low stock alert sent for ${count} variant(s)`);
        } catch (err) {
            console.error('[CRON] Low stock alert job failed:', err);
        }
    }, { noOverlap: true });
}

// --- Job 4: Cancel stale unpaid orders ---
// Runs every 10 minutes. Cancels orders stuck in PENDING for longer than the
// pending-order TTL (pending-order.service.ts, default 60 minutes) — a failed
// or abandoned checkout. This is the real cancellation path now that the
// payment webhooks no longer cancel on a single failed attempt (#16), since
// the same PaymentIntent / PayHere order can be retried.
//
// Goes through cancelPendingOrder (one order at a time, not a bulk
// updateMany) because each stale order reserved real stock at checkout-intent
// creation (roadmap: stock reservation at checkout) that must be released
// back — a bulk status flip would silently leak that stock forever — and its
// Stripe PaymentIntent must be closed first so it can't be paid afterwards.
// The per-order `status: 'PENDING'` guard inside the cancel is still race-safe
// against a payment that completes in the gap between this query and the call.
// Caps how many stale orders one hourly run will process (perf audit #7):
// each is its own transaction on its own pooled connection, so an unbounded
// backlog (e.g. after an outage) could otherwise open hundreds of
// connections in one tick. Left at 200/hour a backlog just drains over a
// couple of runs instead — a stale PENDING order sitting an extra hour
// before its stock/coupon reservation is released is harmless.
const STALE_ORDER_BATCH_LIMIT = 200;

export function startStaleOrderCancellationJob() {
    cron.schedule('*/10 * * * *', async () => {
        try {
            const cutoff = new Date(Date.now() - pendingOrderTtlMs());
            const stale = await prisma.order.findMany({
                where: { status: 'PENDING', createdAt: { lt: cutoff } },
                select: { id: true, paymentIntentId: true, createdAt: true },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                take: STALE_ORDER_BATCH_LIMIT,
            });

            let cancelled = 0;
            for (const o of stale) {
                const done = await cancelPendingOrder(o, 'Cancelled — unpaid order past its reservation window.', {
                    force: isPastForceCancelAge(o.createdAt),
                });
                if (done) cancelled++;
            }

            if (cancelled > 0) console.log(`🛒 Cancelled ${cancelled} stale unpaid order(s)`);
        } catch (err) {
            console.error('[CRON] Stale order cancellation job failed:', err);
        }
    }, { noOverlap: true });
}

// --- Job 5: Prune expired / used refresh tokens ---
// Runs daily at 3am. Tokens are removed on use or detected reuse, but lapsed
// sessions never trigger a delete, so the Token table grows unboundedly otherwise.
export function startTokenPruningJob() {
    cron.schedule('0 3 * * *', async () => {
        try {
            const { count } = await prisma.token.deleteMany({
                where: { expiresAt: { lt: new Date() } },
            });
            if (count > 0) console.log(`🔑 Pruned ${count} expired refresh token(s)`);
        } catch (err) {
            console.error('[CRON] Token pruning job failed:', err);
        }
    }, { noOverlap: true });
}

// --- Job 6: Abandoned-cart recovery ---
// Runs hourly (offset 30 past, so it doesn't pile onto every other job at the
// top of the hour). Emails a signed-in user whose cart has sat untouched for
// a few hours — guest carts are never targeted, since no email is captured
// before checkout, so there's nowhere to send a reminder. Sends at most once
// per abandonment episode: getOrCreateCart clears abandonedEmailSentAt on
// any cart activity, so a renewed-then-abandoned-again cart is eligible
// again once it's gone quiet for another full window.
const ABANDONED_CART_HOURS = 3;

// Extracted from the cron callback so the actual targeting/sending logic is
// directly unit-testable without faking node-cron.
export async function runAbandonedCartRecovery(): Promise<number> {
    if (outboxEnabled()) return runBoundedAbandonedCarts();
    const cutoff = new Date(Date.now() - ABANDONED_CART_HOURS * 60 * 60 * 1000);
    const carts = await prisma.cart.findMany({
        where: {
            userId: { not: null },
            // Marketing mail: only users who opted in (audit #61).
            user: { newsletterOptIn: true },
            updatedAt: { lt: cutoff },
            abandonedEmailSentAt: null,
            items: { some: {} },
        },
        include: {
            user: { select: { id: true, email: true } },
            items: { include: { product: { select: { name: true } } } },
        },
    });

    let sent = 0;
    for (const cart of carts) {
        if (!cart.user?.email) continue;
        try {
            await sendAbandonedCartEmail({
                to: cart.user.email,
                userId: cart.user.id,
                items: cart.items.map((item) => ({ name: item.product.name, quantity: item.quantity })),
            });
        } catch (err) {
            console.error(`[CRON] Abandoned-cart email failed for cart ${cart.id}:`, err);
            continue;
        }
        await prisma.cart.update({ where: { id: cart.id }, data: { abandonedEmailSentAt: new Date() } });
        sent++;
    }

    return sent;
}

export function startAbandonedCartRecoveryJob() {
    cron.schedule('30 * * * *', async () => {
        try {
            const sent = await runAbandonedCartRecovery();
            if (sent > 0) console.log(`📧 Sent ${sent} abandoned-cart recovery email(s)`);
        } catch (err) {
            console.error('[CRON] Abandoned-cart recovery job failed:', err);
        }
    }, { noOverlap: true });
}

// --- Job 7: Data retention ---
// Runs hourly (45 past). Deletes one page each of webhook payloads and
// delivered outbox rows older than 90 days; see runBoundedRetention.
export function startRetentionJob() {
    cron.schedule('45 * * * *', async () => {
        try {
            const removed = await runBoundedRetention();
            if (removed > 0) console.log(`🧹 Removed ${removed} expired webhook / outbox row(s)`);
        } catch (err) {
            console.error('[CRON] Retention job failed:', err);
        }
    }, { noOverlap: true });
}

// Set to false on every API replica except the designated scheduler runner.
// This is a deployment control, not distributed leader election: the deployment
// must ensure exactly one enabled runner before adding another API replica.
let jobsStarted = false;
export function startAllJobs() {
    const setting = process.env.SCHEDULED_JOBS_ENABLED?.trim().toLowerCase();
    if (setting !== undefined && setting !== 'true' && setting !== 'false') {
        throw new Error('SCHEDULED_JOBS_ENABLED must be true or false');
    }
    if (setting === 'false') {
        console.log('⏰ Cron jobs disabled on this API instance');
        return;
    }
    if (jobsStarted) return;
    jobsStarted = true;
    if (outboxEnabled() || distributedJobsEnabled()) {
        startLeasedJobs();
        return;
    }
    startScheduledPostsJob();
    startCartExpiryJob();
    startLowStockAlertJob();
    startStaleOrderCancellationJob();
    startTokenPruningJob();
    startAbandonedCartRecoveryJob();
    startRetentionJob();
    console.log('⏰ Cron jobs started');
}
