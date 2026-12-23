import Logger from '../../utils/Logger';
import type { Review } from './browser';
import { waitForNonce } from './nonce';
import { waitForMinedTransaction } from './replacement';
import { reads } from './rpc';
import type { Plan } from './upgrade';
import { BigNumber, utils } from 'ethers';
import { BackwardsCompatibilityProviderAdapter } from 'hardhat/internal/core/providers/backwards-compatibility';
import { ProviderWrapper } from 'hardhat/internal/core/providers/wrapper';
import type { EthereumProvider, RequestArguments } from 'hardhat/types';

type Transaction = Record<string, string>;
type Prompt = (review: Review) => Promise<string>;

export function walletProvider(upstream: EthereumProvider, plan: Plan, prompt: Prompt) {
    const { account, chainId, nonce, steps } = plan;
    let index = 0;
    let locked = false;
    class Wallet extends ProviderWrapper {
        async request(args: RequestArguments) {
            if (args.method === 'eth_accounts') return [account];
            // hardhat-deploy fills tx.nonce from 'latest' before eth_sendTransaction.
            // Keep historical reads (including replacement searches) untouched.
            if (args.method === 'eth_getTransactionCount' && !locked && steps[index]) {
                const [address, tag] = this._getParams<[string, string]>(args);
                if (address?.toLowerCase() === account.toLowerCase() && (tag === 'latest' || tag === 'pending')) {
                    return waitForNonce(upstream, account, chainId, nonce + index, { tag });
                }
            }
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
            const checkpoint = async () => {
                await waitForNonce(upstream, account, chainId, nextNonce);
                const { number, hash } = await upstream.send('eth_getBlockByNumber', ['latest', false]);
                if (!utils.isHexString(hash, 32) || !utils.isHexString(number)) throw new Error('Invalid RPC block');
                return { number, hash };
            };
            const startBlock = Number((await checkpoint()).number);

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
                checkpoint,
                title: expected.title,
                details: expected.details,
                tx: request,
                index: index + 1,
                total: steps.length
            });
            Logger.log('MetaMask returned ' + hash);
            const minedHash = await waitForMinedTransaction(upstream, hash, request, { startBlock });
            index++;
            locked = false;
            return minedHash;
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
