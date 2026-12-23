const assert = require('node:assert/strict');

describe('MetaMask browser checks', function () {
    const session = { chainId: 31337, account: '0x' + 'Ab'.repeat(20) };
    const block = { number: '0x14', hash: '0x' + '12'.repeat(32) };
    const tx = { from: session.account, nonce: '0xbbf' };
    const hash = '0x' + 'ef'.repeat(32);
    let requestTransaction, calls, responses;
    before(async () => {
        ({ requestTransaction } = await import('./wallet.mjs'));
    });
    beforeEach(() => {
        calls = [];
        responses = {
            eth_accounts: [session.account.toLowerCase()],
            eth_chainId: '0x7a69',
            eth_getBlockByNumber: block,
            eth_sendTransaction: hash
        };
    });
    const run = (retry = false) =>
        requestTransaction(
            {
                request: async ({ method, params }) => {
                    calls.push({ method, params });
                    const value = responses[method];
                    if (value instanceof Error) throw value;
                    return typeof value === 'function' ? value() : value;
                }
            },
            session,
            tx,
            block,
            retry
        );
    const sends = () => calls.filter(({ method }) => method === 'eth_sendTransaction');

    it('checks the exact Hardhat block and selected account before asking once', async () => {
        assert.deepEqual(await run(), { hash });
        assert.deepEqual(calls.find(({ method }) => method === 'eth_getBlockByNumber').params, [block.number, false]);
        assert.deepEqual(sends(), [{ method: 'eth_sendTransaction', params: [tx] }]);
    });

    it('blocks mainnet in rehearsal, different forks, missing blocks and late account changes', async () => {
        const original = responses;
        for (const change of [
            { eth_chainId: '0x1' },
            { eth_getBlockByNumber: { ...block, hash } },
            { eth_getBlockByNumber: null },
            {
                eth_getBlockByNumber: () => {
                    responses.eth_accounts = [];
                    return block;
                }
            },
            {
                eth_getBlockByNumber: () => {
                    responses.eth_chainId = '0x1';
                    return block;
                }
            }
        ]) {
            responses = { ...original, ...change };
            assert.equal((await run()).error, 'preflight');
        }
        assert.equal(sends().length, 0);
    });

    it('distinguishes explicit rejection from timeouts and missing hashes after dispatch', async () => {
        responses.eth_sendTransaction = Object.assign(new Error('Rejected'), { code: 4001 });
        assert.equal((await run()).error, 'rejected');
        responses.eth_sendTransaction = new Error('Wallet timed out');
        assert.equal((await run()).error, 'failed');
        responses.eth_sendTransaction = undefined;
        assert.equal((await run()).error, 'failed');
        assert.equal(sends().length, 3);
    });

    it('accepts a numeric pending nonce on retry and preserves the original hex nonce', async () => {
        responses.eth_getTransactionCount = 3007;
        assert.deepEqual(await run(true), { hash });
        assert.deepEqual(sends(), [
            { method: 'eth_sendTransaction', params: [{ from: session.account, nonce: '0xbbf' }] }
        ]);
    });

    it('requires the same pending nonce in MetaMask on device cancellation or disconnect retries', async () => {
        for (const message of ['Failure_ActionCancelled', 'Device disconnected']) {
            responses.eth_sendTransaction = Object.assign(new Error(message), { code: -32603 });
            assert.deepEqual(await run(), { error: 'failed', message });
            responses.eth_sendTransaction = hash;
            for (const nonce of ['0xbc0', '0xbbe', 3008, 3006, null, undefined]) {
                responses.eth_getTransactionCount = nonce;
                assert.equal((await run(true)).error, 'preflight');
            }
            responses.eth_getTransactionCount = tx.nonce;
            assert.deepEqual(await run(true), { hash });
        }
        assert.equal(sends().length, 4);
        for (const call of sends()) assert.deepEqual(call.params, [tx]);
        for (const call of calls.filter(({ method }) => method === 'eth_getTransactionCount')) {
            assert.deepEqual(call.params, [session.account, 'pending']);
        }
    });
});
