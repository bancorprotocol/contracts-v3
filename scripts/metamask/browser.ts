import type { Step } from './upgrade';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import path from 'path';

export interface Review extends Omit<Step, 'to' | 'data'> {
    tx: Record<string, string>;
    index: number;
    total: number;
    checkpoint: () => Promise<{ number: string; hash: string }>;
}

interface Offer {
    id: string;
    review: Review;
    claimed: boolean;
    notice?: string;
    confirmRetry: boolean;
    timer: NodeJS.Timeout;
    renew: (notice: string, confirmRetry?: boolean) => void;
    finish: (result: string | Error) => void;
}

const assets = new Map([
    ['/', ['text/html', 'index.html']],
    ['/app.js', ['text/javascript', 'app.js']],
    ['/wallet.mjs', ['text/javascript', 'wallet.mjs']],
    ['/style.css', ['text/css', 'style.css']]
]);

// Only Hardhat can enqueue a request. The page can claim it once and report a hash or an error.
export async function openBrowserSession(
    account: string,
    chainId: number,
    { timeout = 10 * 60_000, connectOnly = false } = {}
) {
    const secret = randomBytes(32).toString('hex');
    let pending: Offer | undefined;
    const server = createServer(async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader(
            'Content-Security-Policy',
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
        );
        const reply = (code: number, data: unknown = {}) => {
            res.writeHead(code, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(data));
        };
        try {
            if ('http://' + req.headers.host !== origin) return reply(403);
            const asset = assets.get(req.url ?? '');
            if (req.method === 'GET' && asset) {
                res.setHeader('Content-Type', asset[0] + '; charset=utf-8');
                return res.end(readFileSync(path.join(__dirname, asset[1])));
            }
            if (
                req.method !== 'POST' ||
                req.headers.origin !== origin ||
                req.headers.authorization !== 'Bearer ' + secret ||
                req.headers['content-type'] !== 'application/json'
            ) {
                return reply(403);
            }
            let body = '';
            for await (const chunk of req) {
                body += chunk;
                if (body.length > 1024) return reply(413);
            }
            const { id, hash, error, confirmRetry } = JSON.parse(body);
            if (req.url === '/state') {
                return reply(200, {
                    account,
                    chainId,
                    connectOnly,
                    current: pending && {
                        ...pending.review,
                        id: pending.id,
                        claimed: pending.claimed,
                        confirmRetry: pending.confirmRetry,
                        notice: pending.notice
                    }
                });
            }
            if (!pending || pending.id !== id) return reply(409);
            if (req.url === '/claim' && !pending.claimed) {
                if (pending.confirmRetry && confirmRetry !== true) return reply(409);
                // Once claimed the extension may still broadcast, even if the page closes.
                const offer = pending;
                offer.claimed = true;
                clearTimeout(offer.timer);
                try {
                    const block = await offer.review.checkpoint();
                    if (pending !== offer) return reply(409);
                    return reply(200, block);
                } catch (error) {
                    if (pending === offer) offer.finish(error as Error);
                    return reply(409);
                }
            }
            if (req.url === '/result' && pending.claimed) {
                if (hash === undefined && typeof error === 'string') {
                    if (error === 'rejected') pending.renew('Rejected. Review this step again when ready.');
                    else if (error === 'preflight')
                        pending.renew('Wallet check failed. Verify the account, network and RPC before retrying.');
                    else if (error === 'failed')
                        pending.renew(
                            'No transaction hash returned. Check the device and MetaMask activity before retrying.',
                            true
                        );
                    else pending.finish(new Error('Wallet error. Check wallet activity before continuing.'));
                } else if (error === undefined && typeof hash === 'string' && /^0x[0-9a-f]{64}$/i.test(hash)) {
                    pending.finish(hash);
                } else return reply(400);
                return reply(200);
            }
            reply(409);
        } catch {
            reply(400);
        }
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    return {
        link: origin + '/#' + secret,
        prompt: (review: Review) =>
            new Promise<string>((resolve, reject) => {
                if (connectOnly) throw new Error('Connection check cannot request transactions');
                if (pending) throw new Error('Review already pending');
                const finish = (result: string | Error) => {
                    clearTimeout(pending?.timer);
                    pending = undefined;
                    if (result instanceof Error) reject(result);
                    else resolve(result);
                };
                // A failed send might be a device cancellation or a lost broadcast response.
                // Keep the warning across expiry, reloads and further preflight failures.
                const renew = (notice?: string, confirmRetry = pending?.confirmRetry ?? false) => {
                    const timer = setTimeout(() => renew('Review expired. Check this step again.'), timeout);
                    pending = {
                        id: randomBytes(16).toString('hex'),
                        review,
                        claimed: false,
                        confirmRetry,
                        notice,
                        timer,
                        renew,
                        finish
                    };
                };
                renew();
            }),
        close: () => {
            pending?.finish(new Error('Session closed'));
            server.close();
            server.closeIdleConnections?.();
        }
    };
}
