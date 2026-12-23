const assert = require('node:assert/strict');
const { ethers, network } = require('hardhat');
const { waitForMinedTransaction } = require('./replacement');

describe('MetaMask transaction replacements', function () {
    let rpc, request, startBlock, snapshot;
    beforeEach(async () => {
        assert.equal(network.name, 'hardhat');
        rpc = network.provider;
        const [from, to] = (await rpc.send('eth_accounts')).map(ethers.utils.getAddress);
        assert.equal(Number(await rpc.send('eth_chainId')), 31337);
        request = {
            from,
            to,
            nonce: await rpc.send('eth_getTransactionCount', [from, 'latest']),
            gasPrice: ethers.utils.hexValue(20e9),
            gas: '0x30000',
            value: '0x0',
            data: '0xabcd',
            chainId: '0x7a69'
        };
        snapshot = await rpc.send('evm_snapshot');
        startBlock = Number(await rpc.send('eth_blockNumber'));
        await rpc.send('evm_setAutomine', [false]);
    });

    afterEach(async () => {
        if (snapshot) {
            await rpc.send('evm_setAutomine', [true]);
            await rpc.send('evm_revert', [snapshot]);
        }
    });

    const replace = async (changes = {}) => {
        const hash = await rpc.send('eth_sendTransaction', [request]);
        const fees = request.gasPrice
            ? { gasPrice: ethers.utils.hexValue(40e9) }
            : { maxFeePerGas: ethers.utils.hexValue(40e9), maxPriorityFeePerGas: ethers.utils.hexValue(4e9) };
        const speedup = { ...request, ...fees, ...changes };
        const replacement = await rpc.send('eth_sendTransaction', [speedup]);
        assert.notEqual(hash, replacement);
        await rpc.send('evm_mine');
        return { hash, replacement };
    };

    it('returns the actual mined fee bump through ethers and preserves receipt confirmations', async () => {
        let replacement;
        const reader = new ethers.providers.Web3Provider({
            request: async ({ method, params }) => {
                if (method !== 'eth_sendTransaction') return rpc.send(method, params);
                request = { ...request, ...params[0], from: request.from };
                const mined = await replace();
                replacement = mined.replacement;
                await rpc.send('hardhat_mine', ['0x20']);
                return waitForMinedTransaction(rpc, mined.hash, request, { startBlock, timeoutMs: 2000, pollMs: 5 });
            }
        });
        reader.pollingInterval = 50;
        const tx = await reader.getSigner(request.from).sendTransaction({
            to: request.to,
            data: request.data,
            gasLimit: request.gas,
            gasPrice: request.gasPrice
        });
        const receipt = await tx.wait(2);
        assert.equal(tx.hash, replacement);
        assert.equal(receipt.transactionHash, replacement);
        assert.equal(receipt.status, 1);
        assert(receipt.confirmations >= 2);
    });

    it('finds an EIP-1559 replacement deployment even when the original hash never propagated', async () => {
        delete request.to;
        delete request.gasPrice;
        request.maxFeePerGas = ethers.utils.hexValue(20e9);
        request.maxPriorityFeePerGas = ethers.utils.hexValue(2e9);
        request.from = request.from.toLowerCase();
        request.data = '0x60006000f3';
        const { hash, replacement } = await replace();
        const mined = await waitForMinedTransaction(rpc, hash, request, { startBlock, timeoutMs: 2000, pollMs: 5 });
        assert.equal(mined, replacement);
        const receipt = await rpc.send('eth_getTransactionReceipt', [mined]);
        assert.equal(ethers.utils.getAddress(receipt.contractAddress), ethers.utils.getContractAddress(request));
    });

    for (const [label, change] of [
        ['cancels the transaction', () => ({ to: request.from, data: '0x' })],
        ['changes the destination', () => ({ to: request.from })],
        ['changes the calldata', () => ({ data: '0xabce' })],
        ['changes the amount', () => ({ value: '0x1' })]
    ]) {
        it('stops on a replacement that ' + label, async () => {
            const { hash } = await replace(change());
            await assert.rejects(
                waitForMinedTransaction(rpc, hash, request, { startBlock, timeoutMs: 2000, pollMs: 5 }),
                /differs/
            );
        });
    }

    it('does not accept an unrelated reported hash even if the request was mined', async () => {
        const { replacement } = await replace();
        const unrelated = ethers.utils.hexZeroPad('0x01', 32);
        const wrongHash = {
            send: async (method, params) =>
                method === 'eth_getTransactionByHash' ? rpc.send(method, [replacement]) : rpc.send(method, params)
        };
        await assert.rejects(waitForMinedTransaction(wrongHash, unrelated, request), /differs/);
    });

    it('stops on failed execution and never submits any transaction itself', async () => {
        delete request.to;
        request.data = '0x60006000fd';
        const { hash } = await replace();
        await assert.rejects(
            waitForMinedTransaction(rpc, hash, request, { startBlock, timeoutMs: 2000, pollMs: 5 }),
            /unsuccessful/
        );
    });

    it('times out while still pending without resubmitting', async () => {
        const hash = await rpc.send('eth_sendTransaction', [request]);
        const reader = {
            send: (method, params) => {
                assert(['eth_getTransactionByHash', 'eth_getTransactionCount'].includes(method));
                return rpc.send(method, params);
            }
        };
        await assert.rejects(
            waitForMinedTransaction(reader, hash, request, { startBlock, pollMs: 1, timeoutMs: 20 }),
            /Timed out/
        );
    });
});
