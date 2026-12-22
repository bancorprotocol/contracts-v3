import Logger from '../../utils/Logger';
import type { Review } from './browser';
import type { Plan } from './upgrade';
import { BigNumber, utils } from 'ethers';
import { BackwardsCompatibilityProviderAdapter } from 'hardhat/internal/core/providers/backwards-compatibility';
import { ProviderWrapper } from 'hardhat/internal/core/providers/wrapper';
import type { EthereumProvider, RequestArguments } from 'hardhat/types';
import { setTimeout as sleep } from 'timers/promises';

const reads = new Set([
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

type Transaction = Record<string, string>;
type Prompt = (review: Review) => Promise<string>;

export function walletProvider(upstream: EthereumProvider, plan: Plan, prompt: Prompt) {
    const { account, chainId, nonce, steps } = plan;
    let index = 0;
    let locked = false;
    class Wallet extends ProviderWrapper {
        async request(args: RequestArguments) {
            if (args.method === 'eth_accounts') return [account];
            if (reads.has(args.method)) return upstream.request(args);
            if (args.method !== 'eth_sendTransaction') throw new Error('Unsupported method ' + args.method);
            if (locked || !steps[index]) throw new Error('Unexpected transaction request');
            locked = true; // On failure stay locked, even if a caller retries.
            const [tx] = this._getParams<[Transaction]>(args);
            const expected = await steps[index]();
            const nextNonce = nonce + index;
            if (
                !tx ||
                utils.getAddress(tx.from) !== account ||
                !BigNumber.from(tx.value ?? 0).isZero() ||
                (tx.to == null ? undefined : utils.getAddress(tx.to)) !== expected.to ||
                tx.data?.toLowerCase() !== expected.data.toLowerCase() ||
                (tx.nonce != null && Number(tx.nonce) !== nextNonce) ||
                (tx.chainId != null && Number(tx.chainId) !== chainId)
            ) {
                throw new Error('Unexpected transaction at step ' + (index + 1));
            }
            if (
                Number(await upstream.send('eth_chainId')) !== chainId ||
                Number(await upstream.send('eth_getTransactionCount', [account, 'pending'])) !== nextNonce
            ) {
                throw new Error('Chain or pending nonce changed');
            }

            // Construct a fresh request with only reviewed fields. Fees can be adjusted in MetaMask.
            const request: Transaction = {
                from: account,
                data: expected.data,
                value: '0x0',
                chainId: utils.hexValue(chainId),
                nonce: utils.hexValue(nextNonce)
            };
            if (expected.to) request.to = expected.to;
            for (const field of ['gas', 'gasPrice', 'maxFeePerGas', 'maxPriorityFeePerGas']) {
                if (tx[field] != null) request[field] = utils.hexValue(tx[field]);
            }
            Logger.log('\nReview ' + (index + 1) + '/' + steps.length + ' • ' + expected.title);
            const hash = await prompt({
                title: expected.title,
                details: expected.details,
                tx: request,
                index: index + 1,
                total: steps.length
            });
            Logger.log('MetaMask returned ' + hash);
            // The extension broadcasts. Only retry reads while the independent RPC catches up.
            for (let attempt = 0; attempt < 60; attempt++) {
                const seen = await upstream.send('eth_getTransactionByHash', [hash]);
                if (seen) {
                    if (
                        seen.hash.toLowerCase() !== hash.toLowerCase() ||
                        utils.getAddress(seen.from) !== account ||
                        Number(seen.nonce) !== nextNonce ||
                        !BigNumber.from(seen.value).isZero() ||
                        (seen.to == null ? undefined : utils.getAddress(seen.to)) !== expected.to ||
                        seen.input.toLowerCase() !== expected.data.toLowerCase() ||
                        (seen.chainId != null && Number(seen.chainId) !== chainId)
                    ) {
                        throw new Error(
                            'Broadcast transaction differs from the reviewed request. Stop and inspect ' + hash
                        );
                    }
                    index++;
                    locked = false;
                    return hash;
                }
                await sleep(2000);
            }
            throw new Error('RPC has not seen ' + hash + '. Check wallet activity before continuing.');
        }
    }

    return {
        provider: new BackwardsCompatibilityProviderAdapter(new Wallet(upstream)),
        verify: async () => {
            if (locked || index !== steps.length) throw new Error('Upgrade did not send all expected transactions');
            await plan.verify();
        }
    };
}
