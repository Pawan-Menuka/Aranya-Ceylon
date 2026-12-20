/**
 * Tests for validateImageContent — the magic-byte check that backs up multer's
 * (spoofable) Content-Type filter. The attack it stops: a payload labelled
 * image/png whose bytes are actually HTML/SVG/script.
 */
import { describe, it, expect, vi } from 'vitest';
import type { Request, Response } from 'express';
import { Readable } from 'node:stream';
import { validateImageContent, singleImage } from './upload.js';

// Minimal magic-byte prefixes for the three accepted formats.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]);
const WEBP = Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP', 'ascii'),
]);
// A spoofed "image" that is really an HTML/script payload.
const SPOOF = Buffer.from('<script>alert(1)</script>', 'utf8');

function file(buffer: Buffer, originalname = 'x'): Express.Multer.File {
    return { buffer, originalname } as Express.Multer.File;
}

function mockRes() {
    const res = {} as Response & { statusCode?: number; body?: unknown };
    res.status = vi.fn((n: number) => { res.statusCode = n; return res; }) as never;
    res.json = vi.fn((b: unknown) => { res.body = b; return res; }) as never;
    return res;
}

describe('validateImageContent', () => {
    it('passes real PNG/JPEG/WebP buffers through', () => {
        const next = vi.fn();
        const res = mockRes();
        validateImageContent({ files: [file(PNG), file(JPEG), file(WEBP)] } as unknown as Request, res, next);

        expect(next).toHaveBeenCalledOnce();
        expect(res.status).not.toHaveBeenCalled();
    });

    it('rejects a spoofed Content-Type whose bytes are not an image', () => {
        const next = vi.fn();
        const res = mockRes();
        validateImageContent({ files: [file(SPOOF, 'evil.png')] } as unknown as Request, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(400);
        expect((res.body as { error: string }).error).toContain('evil.png');
    });

    it('rejects the whole batch if any one file is not a real image', () => {
        const next = vi.fn();
        const res = mockRes();
        validateImageContent({ files: [file(PNG), file(SPOOF, 'bad.webp')] } as unknown as Request, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(400);
    });

    it('is a no-op when there are no files', () => {
        const next = vi.fn();
        const res = mockRes();
        validateImageContent({} as Request, res, next);

        expect(next).toHaveBeenCalledOnce();
        expect(res.status).not.toHaveBeenCalled();
    });
});


// singleImage: multer's own rejections become a 4xx that names the problem
// instead of falling through to the global 500 (audit #52 cover uploads).
function multipart(field: string, type: string, bytes: Buffer) {
    const boundary = 'XBOUNDARY';
    const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="a"\r\nContent-Type: ${type}\r\n\r\n`),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return Object.assign(Readable.from([body]), {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(body.length) },
    }) as unknown as Request;
}
function runSingle(req: Request) {
    const res = mockRes();
    return new Promise<{ res: typeof res; next: boolean }>((resolve) => {
        (res.json as unknown as { mockImplementation: (f: (b: unknown) => unknown) => void }).mockImplementation((b: unknown) => {
            res.body = b; resolve({ res, next: false }); return res;
        });
        singleImage('image')(req, res, () => resolve({ res, next: true }));
    });
}

describe('singleImage', () => {
    it('passes a JPEG through with the file attached', async () => {
        const req = multipart('image', 'image/jpeg', JPEG);
        const { next } = await runSingle(req);
        expect(next).toBe(true);
        expect((req as Request & { file?: Express.Multer.File }).file?.buffer.equals(JPEG)).toBe(true);
    });

    it('answers 400 for a type outside JPEG/PNG/WebP', async () => {
        const { res, next } = await runSingle(multipart('image', 'image/svg+xml', SPOOF));
        expect(next).toBe(false);
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'Only JPEG, PNG, and WebP images are allowed.' });
    });

    it('answers 413 for a file over 5MB', async () => {
        const big = Buffer.concat([JPEG, Buffer.alloc(5 * 1024 * 1024 + 1)]);
        const { res } = await runSingle(multipart('image', 'image/jpeg', big));
        expect(res.statusCode).toBe(413);
        expect(res.body).toEqual({ error: 'Image is larger than 5MB.' });
    });

    it('answers 400 for a file sent under another field name', async () => {
        const { res } = await runSingle(multipart('images', 'image/jpeg', JPEG));
        expect(res.statusCode).toBe(400);
        expect(res.body).toEqual({ error: 'Send one image in the "image" field.' });
    });
});
