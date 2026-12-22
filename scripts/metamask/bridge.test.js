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

    it('authenticates, binds a claim to one request, and stops on rejection', async () => {
        const session = await openBrowserSession('test', 31337);
        try {
            const api = client(session.link);
            await assert.rejects(api('state', {}, { Authorization: '' }), /403/);
            await assert.rejects(api('state', {}, { Origin: 'https://example.org' }), /403/);
            const rejection = assert.rejects(session.prompt({ title: 'Review' }), /rejected/);
            const { current } = await api('state');
            const { id } = current;
            await assert.rejects(api('result', { id, error: 'rejected' }), /409/);
            await api('claim', { id });
            await assert.rejects(api('claim', { id }), /409/);
            await assert.rejects(api('result', { id, hash: 'invalid' }), /400/);
            await api('result', { id, error: 'rejected' });
            await rejection;
            await assert.rejects(api('result', { id, error: 'rejected' }), /409/);
        } finally {
            session.close();
        }
    });

    it('expires a pending prompt without requesting a signature again', async () => {
        const session = await openBrowserSession('test', 31337, { timeout: 25 });
        try {
            await assert.rejects(session.prompt({}), /timed out/);
            assert.equal((await client(session.link)('state')).current, undefined);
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

    it('blocks unreviewed bytecode, unexpected requests and changes in nonce or network', async () => {
        assert.throws(() => checkBytecode('0x6000'), /Unexpected/);
        const [from, to] = await hre.network.provider.send('eth_accounts');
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
        await assert.rejects(make({ nonce: nonce + 1 }).send('eth_sendTransaction', [tx]), /nonce/);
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

    it('runs all 15 calls from the real 000067 script with a local wallet and checks the resulting contracts', async () => {
        const [owner, vault, vbnt] = await ethers.getSigners();
        const original = hre.network.provider;
        const deploy = async (name, type, ...args) => {
            const artifact = await deployments.getArtifact(type);
            const instance = await new ethers.ContractFactory(artifact.abi, artifact.bytecode, owner).deploy(...args);
            await instance.deployed();
            await deployments.save(name, {
                abi: artifact.abi,
                address: instance.address,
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
            const bridge = walletProvider(original, plan, async (review) => {
                const result = session.prompt(review);
                const { current } = await api('state');
                assert.deepEqual(current.tx, review.tx);
                await api('claim', { id: current.id });
                const hash = await original.send('eth_sendTransaction', [current.tx]);
                sent.push(hash);
                await api('result', { id: current.id, hash });
                return result;
            });
            hre.network.provider = bridge.provider;
            const upgrade = require('../../deploy/scripts/000067-upgrade-liquidity-protection').default;
            await upgrade(hre);
            assert.equal(sent.length, 15);
            await bridge.verify();
            const next = await ethers.getContract('LiquidityProtection');
            assert((await next.totalPositionsValue(pool)).eq(seeded));
        } finally {
            hre.network.provider = original;
            session.close();
        }
    });
});
