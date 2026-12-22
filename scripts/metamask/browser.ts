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
}

const assets = new Map([
    ['/', ['text/html', 'index.html']],
    ['/app.js', ['text/javascript', 'app.js']],
    ['/style.css', ['text/css', 'style.css']]
]);

// Only Hardhat can enqueue a request. The page can claim it once and report a hash or an error.
export async function openBrowserSession(
    account: string,
    chainId: number,
    { timeout = 10 * 60_000, connectOnly = false } = {}
) {
    const secret = randomBytes(32).toString('hex');
    let pending:
        | { id: string; review: Review; claimed: boolean; finish: (hash?: string, error?: string) => void }
        | undefined;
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
            const { id, hash, error } = JSON.parse(body);
            if (req.url === '/state') {
                return reply(200, {
                    account,
                    chainId,
                    connectOnly,
                    current: pending && { ...pending.review, id: pending.id, claimed: pending.claimed }
                });
            }
            if (!pending || pending.id !== id) return reply(409);
            if (req.url === '/claim' && !pending.claimed) {
                pending.claimed = true;
                return reply(200);
            }
            if (req.url === '/result' && pending.claimed) {
                if (typeof error === 'string') {
                    pending.finish(
                        undefined,
                        error === 'rejected'
                            ? 'Wallet rejected transaction'
                            : 'Wallet error. Check wallet activity before continuing.'
                    );
                } else if (typeof hash === 'string' && /^0x[0-9a-f]{64}$/i.test(hash)) {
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
                const finish = (hash?: string, error?: string) => {
                    clearTimeout(timer);
                    pending = undefined;
                    if (hash) resolve(hash);
                    else reject(new Error(error));
                };
                const timer = setTimeout(
                    () => finish(undefined, 'Wallet timed out. Check wallet activity before continuing.'),
                    timeout
                );
                pending = { id: randomBytes(16).toString('hex'), review, claimed: false, finish };
            }),
        close: () => {
            pending?.finish(undefined, 'Session closed');
            server.close();
            server.closeIdleConnections?.();
        }
    };
}
