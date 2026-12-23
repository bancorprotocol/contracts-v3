const assert = require('node:assert/strict');
const hre = require('hardhat');
const { ethers, deployments } = hre;
const { openBrowserSession } = require('./browser');
const { walletProvider } = require('./provider');
const { checkBytecode, prepareUpgrade } = require('./upgrade');

function client(link) {
    const { origin, hash } = new URL(link);
    return async (route, body = {}, headers = {}) => {
        const response = await fetch(origin + '/' + route, {
            method: 'POST',
            headers: {
                Origin: origin,
                Authorization: 'Bearer ' + hash.slice(1),
                'Content-Type': 'application/json',
                ...headers
            },
            body: JSON.stringify(body)
        });
        if (!response.ok) throw new Error(String(response.status));
        return response.json();
    };
}

describe('MetaMask bridge', function () {
    before(() => {
        assert.equal(hre.network.name, 'hardhat');
    });

    const block = { hash: '0x' + 'ab'.repeat(32), number: '0x1' };
    const review = { title: 'Review', checkpoint: async () => block };

    it('authenticates claims and requires manual confirmation after an ambiguous wallet error', async () => {
        const session = await openBrowserSession('test', 31337);
        try {
            const api = client(session.link);
            await assert.rejects(api('state', {}, { Authorization: '' }), /403/);
            await assert.rejects(api('state', {}, { Origin: 'https://example.org' }), /403/);
            const result = session.prompt(review);
            const { current } = await api('state');
            const { id } = current;
            await assert.rejects(api('result', { id, error: 'rejected' }), /409/);
            assert.deepEqual(await api('claim', { id }), block);
            await assert.rejects(api('claim', { id }), /409/);
            await assert.rejects(api('result', { id, hash: 'invalid' }), /400/);
            await assert.rejects(api('result', { id, hash: block.hash, error: 'rejected' }), /400/);
            await api('result', { id, error: 'rejected' });
            await assert.rejects(api('result', { id, error: 'rejected' }), /409/);
            const next = (await api('state')).current;
            assert.notEqual(next.id, id);
            assert.equal(next.claimed, false);
            await api('claim', { id: next.id });
            await api('result', { id: next.id, error: 'failed' });
            const retry = (await api('state')).current;
            assert(retry, 'Generic device error ended the session');
            assert.equal(retry.confirmRetry, true);
            assert.notEqual(retry.id, next.id);
            await assert.rejects(api('claim', { id: next.id }), /409/);
            await assert.rejects(api('claim', { id: retry.id }), /409/);
            await api('claim', { id: retry.id, confirmRetry: true });
            await api('result', { id: retry.id, error: 'preflight' });
            const afterCheck = (await api('state')).current;
            assert.equal(afterCheck.confirmRetry, true);
            await assert.rejects(api('claim', { id: afterCheck.id }), /409/);
            await api('claim', { id: afterCheck.id, confirmRetry: true });
            await api('result', { id: afterCheck.id, hash: block.hash });
            assert.equal(await result, block.hash);
            assert.equal((await api('state')).current, undefined);
        } finally {
            session.close();
        }
    });

    it('renews only unclaimed offers and never renews an in-flight wallet request', async () => {
        const session = await openBrowserSession('test', 31337, { timeout: 100 });
        try {
            const api = client(session.link);
            const result = session.prompt(review);
            const { current } = await api('state');
            await new Promise((resolve) => setTimeout(resolve, 125));
            const next = (await api('state')).current;
            assert.notEqual(next.id, current.id);
            assert.equal(next.title, current.title);
            assert.equal(next.claimed, false);
            await assert.rejects(api('claim', { id: current.id }), /409/);
            await api('claim', { id: next.id });
            await new Promise((resolve) => setTimeout(resolve, 125));
            assert.equal((await api('state')).current.id, next.id);
            await api('result', { id: next.id, hash: block.hash });
            assert.equal(await result, block.hash);
        } finally {
            session.close();
        }
    });

    it('never queues a transaction during the account check', async () => {
        const session = await openBrowserSession('test', 1, { connectOnly: true });
        try {
            assert.equal((await client(session.link)('state')).connectOnly, true);
            await assert.rejects(session.prompt({}), /cannot request/);
        } finally {
            session.close();
        }
    });

    it('does not impose the next step nonce on historical or unrelated account reads', async () => {
        const [owner, other] = await ethers.getSigners();
        const rpc = hre.network.provider;
        // Both actual counts are above the plan, so checking either against it would fail.
        await owner.sendTransaction({ to: other.address, value: 1 });
        await other.sendTransaction({ to: owner.address, value: 1 });
        const plan = { account: owner.address, chainId: 31337, nonce: 0, steps: [async () => assert.fail()] };
        const { provider } = walletProvider(rpc, plan, () => assert.fail('Unexpected prompt'));
        const block = await rpc.send('eth_blockNumber');
        for (const params of [
            [owner.address, block],
            [other.address, 'pending'],
            [other.address, 'latest']
        ]) {
            assert.equal(
                await provider.send('eth_getTransactionCount', params),
                await rpc.send('eth_getTransactionCount', params)
            );
        }
    });

    it('blocks a duplicate retry when a wallet error follows a successful broadcast', async () => {
        const [owner, recipient] = await ethers.getSigners();
        const session = await openBrowserSession(owner.address, 31337);
        const api = client(session.link);
        const tx = { from: owner.address, to: recipient.address, data: '0x1234' };
        const plan = {
            account: owner.address,
            chainId: 31337,
            nonce: await owner.getTransactionCount(),
            steps: [async () => ({ ...tx, title: 'Review' })]
        };
        try {
            let ready;
            const offered = new Promise((resolve) => (ready = resolve));
            const { provider } = walletProvider(hre.network.provider, plan, (review) => {
                ready();
                return session.prompt(review);
            });
            const stopped = assert.rejects(provider.send('eth_sendTransaction', [tx]), /pending nonce changed/);
            await offered;
            const { current } = await api('state');
            await api('claim', { id: current.id });
            await hre.network.provider.send('eth_sendTransaction', [current.tx]);
            await api('result', { id: current.id, error: 'failed' });
            const retry = (await api('state')).current;
            await assert.rejects(api('claim', { id: retry.id, confirmRetry: true }), /409/);
            await stopped;
            assert.equal((await api('state')).current, undefined);
        } finally {
            session.close();
        }
    });

    it('blocks unreviewed bytecode, unexpected requests and changes in nonce or network', async () => {
        assert.throws(() => checkBytecode('0x6000'), /Unexpected/);
        const [from, to] = await hre.network.provider.send('eth_accounts');
        await hre.network.provider.send('eth_sendTransaction', [{ from, to, value: '0x1' }]);
        const nonce = Number(await hre.network.provider.send('eth_getTransactionCount', [from, 'latest']));
        const make = (changes = {}) =>
            walletProvider(
                hre.network.provider,
                {
                    account: ethers.utils.getAddress(from),
                    chainId: 31337,
                    nonce,
                    steps: [async () => ({ to: ethers.utils.getAddress(to), data: '0x1234' })],
                    ...changes
                },
                () => assert.fail('Unexpected prompt')
            ).provider;
        const tx = { from, to, data: '0x1234' };
        for (const change of [
            { from: to },
            { to: from },
            { data: '0xabcd' },
            { value: '0x1' },
            { chainId: 1 },
            { nonce: nonce + 1 }
        ]) {
            await assert.rejects(make().send('eth_sendTransaction', [{ ...tx, ...change }]), /Unexpected/);
        }
        await assert.rejects(make({ chainId: 1 }).send('eth_sendTransaction', [tx]), /Chain/);
        await assert.rejects(make({ nonce: nonce - 1 }).send('eth_sendTransaction', [tx]), /nonce/);
        await assert.rejects(make().send('eth_sendRawTransaction', []), /Unsupported/);
        await assert.rejects(make().send('personal_sign', []), /Unsupported/);
    });

    it('stops if a wallet reports an unrelated transaction', async () => {
        const [signer, recipient] = await ethers.getSigners();
        const previous = await signer.sendTransaction({ to: recipient.address, value: 1 });
        const plan = {
            account: signer.address,
            chainId: 31337,
            nonce: await signer.getTransactionCount(),
            steps: [async () => ({ title: 'Test call', to: recipient.address, data: '0x1234' })]
        };
        const { provider } = walletProvider(hre.network.provider, plan, async () => previous.hash);
        const send = () =>
            provider.send('eth_sendTransaction', [{ from: signer.address, to: recipient.address, data: '0x1234' }]);
        await assert.rejects(send(), /differs/);
        await assert.rejects(send(), /Unexpected/);
    });

    it('runs 000067 with lowercase records, lagging RPC reads, a speed-up and a device retry', async () => {
        const [owner, vault, vbnt] = await ethers.getSigners();
        const original = hre.network.provider;
        // Match the casing of the mainnet v2 records, including the target at step 5.
        const lowercase = new Set([
            'ContractRegistry',
            'LiquidityProtectionSettings',
            'LiquidityProtectionStats',
            'LiquidityProtectionStore',
            'LiquidityProtectionWallet'
        ]);
        const deploy = async (name, type, ...args) => {
            const artifact = await deployments.getArtifact(type);
            const instance = await new ethers.ContractFactory(artifact.abi, artifact.bytecode, owner).deploy(...args);
            await instance.deployed();
            await deployments.save(name, {
                abi: artifact.abi,
                address: lowercase.has(name) ? instance.address.toLowerCase() : instance.address,
                transactionHash: instance.deployTransaction.hash
            });
            return instance;
        };
        await deployments.all();
        await deployments.save('MasterVault', { address: vault.address, abi: [] });
        const token = await deploy('BNT', 'DSToken', 'Test token', 'BNT', 18);
        const gov = await deploy('BNTGovernance', 'TokenGovernance', token.address);
        const vgov = await deploy('VBNTGovernance', 'TokenGovernance', vbnt.address);
        const registry = await deploy('ContractRegistry', 'ContractRegistry');
        const settings = await deploy(
            'LiquidityProtectionSettings',
            'LiquidityProtectionSettings',
            token.address,
            registry.address
        );
        const stats = await deploy('LiquidityProtectionStats', 'LiquidityProtectionStats');
        const system = await deploy('LiquidityProtectionSystemStore', 'LiquidityProtectionSystemStore');
        const store = await deploy('LiquidityProtectionStore', 'LiquidityProtectionStore');
        const wallet = await deploy('LiquidityProtectionWallet', 'TokenHolder');
        const old = await deploy(
            'LegacyLiquidityProtection6',
            'TestLiquidityProtection',
            vault.address,
            settings.address,
            store.address,
            stats.address,
            system.address,
            wallet.address,
            gov.address,
            vgov.address
        );
        await deployments.save('LiquidityProtection', await deployments.get('LegacyLiquidityProtection6'));
        await registry.registerAddress(ethers.utils.formatBytes32String('LiquidityProtection'), old.address);
        await gov.grantRole(await gov.ROLE_GOVERNOR(), owner.address);
        for (const contract of [stats, system]) await contract.grantRole(await contract.ROLE_OWNER(), old.address);
        await store.transferOwnership(old.address);
        await old.acceptStoreOwnership();
        await wallet.transferOwnership(old.address);
        await old.acceptWalletOwnership();
        await old.enableRemoving(true);
        const factory = await deploy('ConverterFactory', 'ConverterFactory');
        const typed = await deploy('StandardPoolConverterFactory', 'StandardPoolConverterFactory');
        await factory.registerTypedConverterFactory(typed.address);
        const converters = await deploy('ConverterRegistry', 'ConverterRegistry', registry.address);
        const data = await deploy('ConverterRegistryData', 'ConverterRegistryData', registry.address);
        const name = ethers.utils.formatBytes32String;
        await registry.registerAddress(name('ConverterFactory'), factory.address);
        await registry.registerAddress(name('BancorConverterRegistry'), converters.address);
        await registry.registerAddress(name('BancorConverterRegistryData'), data.address);
        const eth = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
        await converters.newConverter(3, 'Pool', 'PT', 18, 1000000, [eth, token.address], [500000, 500000]);
        const pool = await converters.getAnchor(0);
        await settings.addPoolToWhitelist(pool);
        await settings.addPoolToWhitelist(vault.address); // zero total, omitted from the seed
        const seeded = ethers.utils.parseEther('123.456');
        await old.setTotalPositionsValue(pool, seeded);
        await assert.rejects(prepareUpgrade(hre, vault.address, 31337), /must own/);
        const plan = await prepareUpgrade(hre, owner.address, 31337);
        const session = await openBrowserSession(owner.address, 31337);
        try {
            const api = client(session.link);
            const sent = [];
            // Just after step 8, hardhat-deploy reads latest, then the bridge reads pending
            // when opening the review and again on each claim. Simulate a lagging backend.
            const checks = ['latest', 'pending', 'pending', 'pending'];
            let stale = true;
            const delayedRead = async (method, params) => {
                if (sent.length === 8 && method === 'eth_getTransactionCount' && params[1] === checks[0]) {
                    if (stale) {
                        stale = false;
                        return ethers.utils.hexValue(plan.nonce + 7);
                    }
                    checks.shift();
                    stale = true;
                }
                return original.send(method, params);
            };
            const rpc = Object.create(original, { send: { value: delayedRead } });
            const bridge = walletProvider(rpc, plan, async (review) => {
                const result = session.prompt(review);
                let { current } = await api('state');
                assert.deepEqual(current.tx, review.tx);
                await api('claim', { id: current.id });
                if (current.index === 9) {
                    await api('result', { id: current.id, error: 'failed' });
                    assert.equal(sent.length, 8);
                    assert.equal(await store.owner(), (await deployments.get('LiquidityProtection')).address);
                    assert.equal(await wallet.owner(), old.address);
                    const retry = (await api('state')).current;
                    assert.notEqual(retry.id, current.id);
                    assert.equal(retry.index, 9);
                    assert.deepEqual(retry.tx, current.tx);
                    assert.equal(retry.confirmRetry, true);
                    current = retry;
                    await api('claim', { id: current.id, confirmRetry: true });
                }
                let hash;
                if (current.index === 1) {
                    // Report the initial deployment hash, then mine only the fee bump.
                    const tx = { ...current.tx, gasPrice: ethers.utils.hexValue(20e9) };
                    delete tx.maxFeePerGas;
                    delete tx.maxPriorityFeePerGas;
                    await original.send('evm_setAutomine', [false]);
                    try {
                        hash = await original.send('eth_sendTransaction', [tx]);
                        tx.gasPrice = ethers.utils.hexValue(40e9);
                        sent.push(await original.send('eth_sendTransaction', [tx]));
                        await original.send('evm_mine');
                    } finally {
                        await original.send('evm_setAutomine', [true]);
                    }
                } else {
                    hash = await original.send('eth_sendTransaction', [current.tx]);
                    sent.push(hash);
                }
                await api('result', { id: current.id, hash });
                return result;
            });
            hre.network.provider = bridge.provider;
            const upgrade = require('../../deploy/scripts/000067-upgrade-liquidity-protection').default;
            await upgrade(hre);
            assert.equal(sent.length, 15);
            assert.deepEqual(checks, []);
            assert.equal((await deployments.get('LiquidityProtection')).transactionHash, sent[0]);
            await bridge.verify();
            const next = await ethers.getContract('LiquidityProtection');
            assert((await next.totalPositionsValue(pool)).eq(seeded));
        } finally {
            hre.network.provider = original;
            session.close();
        }
    });
});
