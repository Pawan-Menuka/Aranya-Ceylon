import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    send: vi.fn(),
    audit: vi.fn(),
    construct: vi.fn(),
}));
vi.mock('resend', () => ({
    Resend: class {
        emails = { send: mocks.send };
        constructor(key: string) { mocks.construct(key); }
    },
}));
vi.mock('./audit.service.js', () => ({ writeAuditLog: mocks.audit }));

// The first dynamic import of the email module transforms and loads its whole
// dependency graph. On a loaded machine that exceeded the 5 s test timeout, and
// the late `send` call of the timed-out test then leaked into the next one
// (audit #61). Pay that cost once, up front, with a generous budget.
beforeAll(async () => {
    vi.stubEnv('RESEND_API_KEY', 're_fixture_never_sent');
    await import('./email.service.js');
    vi.unstubAllEnvs();
}, 60_000);

beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv('RESEND_API_KEY', 're_fixture_never_sent');
    vi.stubEnv('EMAIL_FROM', 'orders@shop.example');
    mocks.send.mockResolvedValue({ data: { id: 'fixture' }, error: null });
    mocks.audit.mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Network must not be used by email unit tests'); }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('verification email uses public BFF entry point', { timeout: 20_000 }, () => {
    it('uses the first trimmed frontend origin and strips trailing slashes', async () => {
        vi.stubEnv('FRONTEND_URL', '  https://shop.example/// , https://secondary.example ');
        vi.stubEnv('API_URL', 'https://private-api.example');
        const { sendVerificationEmail } = await import('./email.service.js');
        await sendVerificationEmail({ to: 'customer@fixture.example', token: 'fixture-token' });
        expect(mocks.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            from: 'orders@shop.example', to: 'customer@fixture.example', subject: 'Verify your Aranya Ceylon email',
        }));
        const html = mocks.send.mock.calls[0]![0].html as string;
        expect(html).toContain('href="https://shop.example/api/auth/verify?token=fixture-token"');
        expect(html).not.toContain('private-api.example');
        expect(html).not.toContain('secondary.example');
        expect(html).not.toContain('shop.example//');
        expect(mocks.audit).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });
    it('keeps token encoding intact through the BFF URL', async () => {
        vi.stubEnv('FRONTEND_URL', 'https://shop.example');
        const token = 'fixture+/=?& #"<>%';
        const { sendVerificationEmail } = await import('./email.service.js');
        await sendVerificationEmail({ to: 'customer@fixture.example', token });
        const html = mocks.send.mock.calls[0]![0].html as string;
        const link = /href="([^"]+)"/.exec(html)![1]!;
        expect(link).toBe(`https://shop.example/api/auth/verify?token=${encodeURIComponent(token)}`);
        const url = new URL(link);
        expect(url.pathname).toBe('/api/auth/verify');
        expect(url.searchParams.get('token')).toBe(token);
        expect([...url.searchParams.keys()]).toEqual(['token']);
        expect(fetch).not.toHaveBeenCalled();
    });
    it('preserves the local frontend default when origin is unset', async () => {
        vi.stubEnv('FRONTEND_URL', undefined);
        const { sendVerificationEmail } = await import('./email.service.js');
        await sendVerificationEmail({ to: 'customer@fixture.example', token: 'local-fixture' });
        expect(mocks.send.mock.calls[0]![0].html).toContain('href="http://localhost:3000/api/auth/verify?token=local-fixture"');
        expect(fetch).not.toHaveBeenCalled();
    });
    it('retains SDK error auditing and rejects failed sends without network', async () => {
        vi.stubEnv('FRONTEND_URL', 'https://shop.example');
        mocks.send.mockResolvedValueOnce({ data: null, error: { name: 'fixture_error', message: 'fixture send denied' } });
        const { sendVerificationEmail } = await import('./email.service.js');
        await expect(sendVerificationEmail({ to: 'customer@fixture.example', token: 'fixture-token' })).rejects.toThrow('fixture_error: fixture send denied');
        expect(mocks.audit).toHaveBeenCalledExactlyOnceWith({
            event: 'EMAIL_SEND_FAILED', targetType: 'Email', targetId: 'customer@fixture.example',
            diff: { type: 'EMAIL_VERIFICATION', error: 'fixture_error: fixture send denied' },
        });
        expect(fetch).not.toHaveBeenCalled();
    });
    it('retains transport failure auditing and rethrows the original failure', async () => {
        vi.stubEnv('FRONTEND_URL', 'https://shop.example');
        const failure = new Error('fixture offline');
        mocks.send.mockRejectedValueOnce(failure);
        const { sendVerificationEmail } = await import('./email.service.js');
        await expect(sendVerificationEmail({ to: 'customer@fixture.example', token: 'fixture-token' })).rejects.toBe(failure);
        expect(mocks.audit).toHaveBeenCalledExactlyOnceWith({
            event: 'EMAIL_SEND_FAILED', targetType: 'Email', targetId: 'customer@fixture.example',
            diff: { type: 'EMAIL_VERIFICATION', error: 'fixture offline' },
        });
        expect(fetch).not.toHaveBeenCalled();
    });
});


describe('abandoned-cart reminder is unsubscribable (audit #61)', { timeout: 20_000 }, () => {
    it('carries a signed unsubscribe link in the body and the List-Unsubscribe header', async () => {
        vi.stubEnv('FRONTEND_URL', 'https://shop.example');
        const { sendAbandonedCartEmail } = await import('./email.service.js');
        const { unsubscribeToken } = await import('./unsubscribe.service.js');
        await sendAbandonedCartEmail({ to: 'customer@fixture.example', userId: 'user_1', items: [{ name: 'Cinnamon <b>', quantity: 2 }] });
        const mail = mocks.send.mock.calls[0]![0];
        const link = `https://shop.example/api/auth/unsubscribe?u=user_1&t=${unsubscribeToken('user_1')}`;
        expect(mail.headers).toEqual({ 'List-Unsubscribe': `<${link}>` });
        expect(mail.html).toContain(`href="${link.replace(/&/g, '&amp;')}">Unsubscribe</a>`);
        expect(mail.html).toContain('Cinnamon &lt;b&gt; × 2');
    });
});

describe('durable email transport', () => {
    const payload = { mail: { from: 'orders@shop.example', to: 'customer@fixture.example', subject: 'Frozen subject', html: '<p>Frozen body</p>', replyTo: 'support@shop.example' }, type: 'CONTACT' };
    it('sends the frozen provider body and stable retry key through an abortable request', async () => {
        const transport = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'fixture-receipt' }), { status: 200 }));
        vi.stubGlobal('fetch', transport);
        const { deliverQueuedEmail } = await import('./email.service.js');
        await expect(deliverQueuedEmail(payload, 'outbox/fixture-id')).resolves.toBe('fixture-receipt');
        const [url, request] = transport.mock.calls[0]!;
        expect(url).toBe('https://api.resend.com/emails');
        expect(request.method).toBe('POST');
        expect(request.headers).toEqual({ Authorization: 'Bearer re_fixture_never_sent', 'content-type': 'application/json', 'Idempotency-Key': 'outbox/fixture-id' });
        expect(request.signal).toBeInstanceOf(AbortSignal);
        expect(JSON.parse(request.body)).toEqual({ from: payload.mail.from, to: payload.mail.to, subject: payload.mail.subject, html: payload.mail.html, reply_to: payload.mail.replyTo });
        expect(mocks.send).not.toHaveBeenCalled(); expect(mocks.audit).not.toHaveBeenCalled();
    });
    it('rejects provider failures with a generic error without parsing private provider diagnostics', async () => {
        const json = vi.fn(); vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json }));
        const { deliverQueuedEmail } = await import('./email.service.js');
        await expect(deliverQueuedEmail(payload, 'outbox/fixture-id')).rejects.toThrow('EMAIL_PROVIDER_REJECTED');
        expect(json).not.toHaveBeenCalled(); expect(mocks.audit).not.toHaveBeenCalled();
    });
    it.each([{}, { id: '' }])('rejects ambiguous success receipts %j', async result => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(result), { status: 200 })));
        const { deliverQueuedEmail } = await import('./email.service.js');
        await expect(deliverQueuedEmail(payload, 'outbox/fixture-id')).rejects.toThrow('EMAIL_PROVIDER_AMBIGUOUS');
    });
    it('passes mail headers such as List-Unsubscribe through to the provider', async () => {
        const transport = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'fixture-receipt' }), { status: 200 }));
        vi.stubGlobal('fetch', transport);
        const { deliverQueuedEmail } = await import('./email.service.js');
        const headers = { 'List-Unsubscribe': '<https://shop.example/api/auth/unsubscribe?u=a&t=b>' };
        await deliverQueuedEmail({ ...payload, mail: { ...payload.mail, headers } }, 'outbox/fixture-id');
        expect(JSON.parse(transport.mock.calls[0]![1].body).headers).toEqual(headers);
    });
    it('rejects invalid payloads before any transport call', async () => {
        const { deliverQueuedEmail } = await import('./email.service.js');
        await expect(deliverQueuedEmail({ mail: { to: 'customer@fixture.example' } }, 'outbox/fixture-id')).rejects.toThrow('OUTBOX_INVALID_PAYLOAD');
        expect(fetch).not.toHaveBeenCalled();
    });
});
