const assert = require('node:assert/strict');
const { waitForNonce } = require('./nonce');

describe('MetaMask deployer nonce checks', () => {
    const account = '0x1111111111111111111111111111111111111111';
    const check = (send, options) => waitForNonce({ send }, account, 1, 10, { pollMs: 1, ...options });

    for (const tag of ['pending', 'latest']) {
        it('waits for stale ' + tag + ' reads to catch up and returns the RPC quantity', async () => {
            const counts = ['0x9', '0x8', '0xa'];
            let chainReads = 0;
            const send = async (method, params) => {
                if (method === 'eth_chainId') {
                    chainReads++;
                    return '0x1';
                }
                assert.equal(method, 'eth_getTransactionCount');
                assert.deepEqual(params, [account, tag]);
                return counts.shift();
            };
            assert.equal(await check(send, tag === 'pending' ? {} : { tag }), '0xa');
            assert.equal(chainReads, 3);
        });
    }

    it('never retries a nonce above the expected value', async () => {
        const responses = ['0x1', '0xb', '0x1', '0xa'];
        await assert.rejects(
            check(async () => responses.shift()),
            /pending nonce changed from 10 to 11/
        );
        assert.equal(responses.length, 2);
    });

    it('rechecks the chain before each nonce read and stops if it changes', async () => {
        const responses = ['0x1', '0x9', '0x2', '0xa'];
        await assert.rejects(
            check(async () => responses.shift()),
            /Chain changed/
        );
        assert.deepEqual(responses, ['0xa']);
    });

    it('rejects malformed or unsafe quantities even if coercion would give the expected value', async () => {
        for (const value of [null, 10, '10', '0x', '0x0a', '0xgg', '0x20000000000000']) {
            const send = async (method) => (method === 'eth_chainId' ? '0x1' : value);
            await assert.rejects(check(send), /Invalid RPC pending nonce/);
        }
        await assert.rejects(
            check(async () => true),
            /Invalid RPC chain ID/
        );
    });

    it('reports the last stale nonce when the deadline expires during a polling delay', async () => {
        const send = async (method) => (method === 'eth_chainId' ? '0x1' : '0x0');
        await assert.rejects(
            check(send, { timeoutMs: 20, pollMs: 5000 }),
            /Timed out waiting for pending nonce 10, last seen 0/
        );
    });

    it('bounds time spent waiting for stalled upstream requests', async () => {
        const stalled = new Promise(() => {});
        await assert.rejects(
            check(() => stalled, { timeoutMs: 20 }),
            /Timed out waiting for pending nonce 10/
        );
        const send = async (method) => (method === 'eth_chainId' ? '0x1' : stalled);
        await assert.rejects(check(send, { tag: 'latest', timeoutMs: 20 }), /Timed out waiting for latest nonce 10/);
    });
});
