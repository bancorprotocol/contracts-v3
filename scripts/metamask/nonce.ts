import type { EthereumProvider } from 'hardhat/types';
import { setTimeout as sleep } from 'timers/promises';

interface NonceOptions {
    tag?: 'pending' | 'latest';
    timeoutMs?: number;
    pollMs?: number;
}

function quantity(value: unknown, name: string): string {
    if (
        typeof value !== 'string' ||
        !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value) ||
        !Number.isSafeInteger(Number(value))
    ) {
        throw new Error('Invalid RPC ' + name);
    }
    return value;
}

// A load-balanced RPC may serve the previous nonce just after a receipt was mined.
// Wait only for lower counts. A higher count may indicate an unexpected transaction.
export async function waitForNonce(
    upstream: Pick<EthereumProvider, 'send'>,
    account: string,
    chainId: number,
    expected: number,
    { tag = 'pending', timeoutMs = 60_000, pollMs = 2000 }: NonceOptions = {}
): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last: number | undefined;
    // One deadline includes upstream retries, stalled reads and polling delays.
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            const detail = last === undefined ? '' : ', last seen ' + last;
            reject(new Error('Timed out waiting for ' + tag + ' nonce ' + expected + detail));
        }, timeoutMs);
    });
    try {
        for (;;) {
            const chain = await Promise.race([upstream.send('eth_chainId'), deadline]);
            if (Number(quantity(chain, 'chain ID')) !== chainId) throw new Error('Chain changed');
            const result = await Promise.race([upstream.send('eth_getTransactionCount', [account, tag]), deadline]);
            const count = quantity(result, tag + ' nonce');
            last = Number(count);
            if (last === expected) return count;
            if (last > expected) throw new Error('Deployer ' + tag + ' nonce changed from ' + expected + ' to ' + last);
            await Promise.race([sleep(pollMs, undefined, { ref: false }), deadline]);
        }
    } finally {
        clearTimeout(timer);
    }
}
