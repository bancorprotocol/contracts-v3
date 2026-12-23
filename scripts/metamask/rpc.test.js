const assert = require('node:assert/strict');
const { HttpProvider } = require('hardhat/internal/core/providers/http');
const { MockAgent } = require('undici');
const { readProvider } = require('./rpc');

describe('MetaMask read-only RPC provider', () => {
    let agent, intercept, rpc, delays;

    beforeEach(() => {
        // Exercise Hardhat's real HTTP error mapping with no network or wall-clock delays.
        const url = 'http://127.0.0.1:8557';
        agent = new MockAgent();
        agent.disableNetConnect();
        intercept = () => agent.get(url).intercept({ method: 'POST', path: '/' });
        delays = [];
        rpc = readProvider(new HttpProvider(url, 'test', {}, 120000, agent), async (ms) => delays.push(ms));
    });

    afterEach(async () => {
        await agent.close();
    });

    it('backs off exponentially and recovers from transport failures on the last allowed read', async () => {
        intercept().reply(429, 'Too many requests');
        intercept().reply(502, 'Bad gateway');
        intercept().replyWithError(Object.assign(new Error('Timeout'), { code: 'UND_ERR_HEADERS_TIMEOUT' }));
        intercept().replyWithError(Object.assign(new Error('Timeout'), { type: 'request-timeout' }));
        intercept().replyWithError(Object.assign(new Error('Unavailable'), { code: 'ECONNREFUSED' }));
        intercept().reply(200, { jsonrpc: '2.0', id: 6, result: '0x42' });

        assert.equal(await rpc.send('eth_blockNumber'), '0x42');
        assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000]);
    });

    it('stops after five retries and preserves the final RPC error', async () => {
        for (let id = 1; id <= 6; id++) {
            intercept().reply(200, { jsonrpc: '2.0', id, error: { code: -32005, message: 'Limit exceeded ' + id } });
        }
        await assert.rejects(rpc.send('eth_blockNumber'), { code: -32005, message: 'Limit exceeded 6' });
        assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000]);
    });

    it('returns deterministic failures immediately even if the message mentions rate limits', async () => {
        const error = { code: -32000, message: 'execution reverted: rate limit exceeded', data: '0x1234' };
        intercept().reply(200, { jsonrpc: '2.0', id: 1, error });
        await assert.rejects(rpc.send('eth_estimateGas', [{ data: '0x1234' }]), error);
        assert.deepEqual(delays, []);
    });

    it('does not forward signing, transaction submission or node mutations', async () => {
        for (const method of ['eth_sendTransaction', 'eth_sendRawTransaction', 'personal_sign', 'hardhat_reset']) {
            await assert.rejects(rpc.send(method), new Error('Unsupported method ' + method));
        }
        assert.deepEqual(await rpc.send('eth_accounts'), []);
        assert.deepEqual(delays, []);
    });
});
