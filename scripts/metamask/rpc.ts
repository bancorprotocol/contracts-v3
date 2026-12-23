import Logger from '../../utils/Logger';
import { BackwardsCompatibilityProviderAdapter } from 'hardhat/internal/core/providers/backwards-compatibility';
import { ProviderWrapper } from 'hardhat/internal/core/providers/wrapper';
import type { EthereumProvider, RequestArguments } from 'hardhat/types';
import { setTimeout as sleep } from 'timers/promises';

export const reads = new Set([
    'eth_chainId',
    'net_version',
    'eth_blockNumber',
    'eth_call',
    'eth_estimateGas',
    'eth_gasPrice',
    'eth_maxPriorityFeePerGas',
    'eth_feeHistory',
    'eth_getBalance',
    'eth_getBlockByNumber',
    'eth_getBlockByHash',
    'eth_getCode',
    'eth_getStorageAt',
    'eth_getLogs',
    'eth_getTransactionByHash',
    'eth_getTransactionCount',
    'eth_getTransactionReceipt',
    'web3_clientVersion'
]);

function transient(error: unknown) {
    const { code, number, message } = error as { code?: string | number; number?: number; message?: string };
    if (/revert|invalid params|insufficient funds/i.test(message ?? '')) return false;
    return (
        [108, 109, 110].includes(number ?? 0) ||
        [-32005, 429, 502, 503, 504].includes(Number(code)) ||
        /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|UND_ERR_(CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/.test(
            String(code)
        ) ||
        /rate.?limit|too many requests|temporarily unavailable|gateway timeout/i.test(message ?? '')
    );
}

// Install before ethers first obtains its provider, so reads inside the migration also get retries.
export function readProvider(original: EthereumProvider, delay = sleep) {
    class Reads extends ProviderWrapper {
        async request(args: RequestArguments) {
            if (args.method === 'eth_accounts') return [];
            if (!reads.has(args.method)) throw new Error('Unsupported method ' + args.method);
            for (let attempt = 0; ; attempt++) {
                try {
                    return await original.request(args);
                } catch (error) {
                    if (attempt >= 5 || !transient(error)) throw error;
                    const seconds = 2 ** attempt;
                    Logger.warn('Retrying ' + args.method + ' in ' + seconds + 's after a temporary RPC error');
                    await delay(seconds * 1000);
                }
            }
        }
    }
    return new BackwardsCompatibilityProviderAdapter(new Reads(original));
}
