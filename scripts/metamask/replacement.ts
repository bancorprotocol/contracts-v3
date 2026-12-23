import Logger from '../../utils/Logger';
import { BigNumber, utils } from 'ethers';
import type { EthereumProvider } from 'hardhat/types';
import { setTimeout as sleep } from 'timers/promises';

type Reader = Pick<EthereumProvider, 'send'>;
type Transaction = Record<string, string>;

const address = (value?: string) => (value == null ? undefined : utils.getAddress(value));

function verifyIntent(tx: Transaction, request: Transaction, hash: string) {
    if (
        tx.hash?.toLowerCase() !== hash.toLowerCase() ||
        address(tx.from) !== address(request.from) ||
        address(tx.to) !== address(request.to) ||
        Number(tx.nonce) !== Number(request.nonce) ||
        !BigNumber.from(tx.value).eq(request.value) ||
        tx.input?.toLowerCase() !== request.data.toLowerCase() ||
        (tx.chainId != null && Number(tx.chainId) !== Number(request.chainId)) ||
        ![0, 1, 2].includes(Number(tx.type ?? 0))
    ) {
        throw new Error('Broadcast transaction differs from the reviewed request. Stop and inspect ' + hash);
    }
}

// Only search once the mined account nonce has advanced. Find the first block where
// that happened using small nonce reads, then fetch just one block with transactions.
async function findMinedNonce(rpc: Reader, request: Transaction, startBlock: number, head: number) {
    const nonce = Number(request.nonce);
    const sender = request.from.toLowerCase();
    let low = startBlock;
    let high = head;
    while (low < high) {
        const mid = Math.floor((low + high) / 2);
        const count = await rpc.send('eth_getTransactionCount', [request.from, utils.hexValue(mid)]);
        if (Number(count) > nonce) high = mid;
        else low = mid + 1;
    }
    const block = await rpc.send('eth_getBlockByNumber', [utils.hexValue(high), true]);
    return block?.transactions.find(
        (tx: Transaction) => tx.from.toLowerCase() === sender && Number(tx.nonce) === nonce
    );
}

// Resolve speed-ups before handing the hash to ethers. Otherwise tx.wait() rejects
// even a fee-only replacement and hardhat-deploy never saves the mined deployment.
export async function waitForMinedTransaction(
    rpc: Reader,
    hash: string,
    request: Transaction,
    {
        startBlock,
        timeoutMs = 30 * 60_000,
        pollMs = 4000
    }: { startBlock?: number; timeoutMs?: number; pollMs?: number } = {}
): Promise<string> {
    if (!utils.isHexString(hash, 32)) throw new Error('Invalid transaction hash from wallet');
    const deadline = Date.now() + timeoutMs;
    let candidate = hash;
    let searchedHead = -1;
    do {
        const tx = await rpc.send('eth_getTransactionByHash', [candidate]);
        if (tx) verifyIntent(tx, request, candidate);
        if (tx?.blockNumber != null) {
            const receipt = await rpc.send('eth_getTransactionReceipt', [candidate]);
            if (receipt && receipt.blockHash === tx.blockHash) {
                if (receipt.transactionHash.toLowerCase() !== candidate.toLowerCase() || Number(receipt.status) !== 1) {
                    throw new Error('Missing or unsuccessful receipt for ' + candidate);
                }
                if (Number(await rpc.send('eth_chainId')) !== Number(request.chainId)) {
                    throw new Error('Chain changed while waiting for ' + candidate);
                }
                if (candidate !== hash) Logger.log('Verified mined replacement ' + candidate + ' for ' + hash);
                return candidate;
            }
        } else if (
            Number(await rpc.send('eth_getTransactionCount', [request.from, 'latest'])) > Number(request.nonce)
        ) {
            const head = Number(await rpc.send('eth_blockNumber'));
            if (head !== searchedHead) {
                const mined = await findMinedNonce(rpc, request, startBlock ?? Math.max(head - 32, 0), head);
                searchedHead = head;
                if (mined) {
                    verifyIntent(mined, request, mined.hash);
                    if (candidate !== mined.hash) {
                        candidate = mined.hash;
                        continue;
                    }
                }
            }
        }
        await sleep(pollMs);
    } while (Date.now() < deadline);
    throw new Error('Timed out waiting for ' + candidate + '. Check wallet activity and receipts before continuing.');
}
