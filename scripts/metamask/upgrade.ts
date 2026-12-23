import { BigNumber, Contract, utils } from 'ethers';
import type { HardhatRuntimeEnvironment } from 'hardhat/types';

// Creation bytecode built from contracts-solidity bbdc2e8d with the release compiler settings.
const reviewedBytecode = '0x8a667b2b731f0bb4fe46db4fd7bbcdf4c53f93cbd9f9e8a2f606161e7243529d';
const key = utils.formatBytes32String('LiquidityProtection');

export interface Step {
    title: string;
    to?: string;
    data: string;
    details: string[];
}

export interface Plan {
    account: string;
    chainId: number;
    nonce: number;
    steps: Array<() => Promise<Step>>;
    verify: () => Promise<void>;
}

export function checkBytecode(bytecode: string) {
    if (utils.keccak256(bytecode) !== reviewedBytecode) {
        throw new Error('Unexpected LiquidityProtection bytecode. Check the patched npm release and local artifacts.');
    }
}

export async function prepareUpgrade(hre: HardhatRuntimeEnvironment, account: string, chainId: number): Promise<Plan> {
    const { deployments, ethers } = hre;
    const provider = ethers.provider;
    if (Number(await provider.send('eth_chainId', [])) !== chainId) throw new Error('Wrong upstream chain');

    const artifact = await deployments.getExtendedArtifact('LiquidityProtection');
    // The local test suite also exercises the bridge on a clean checkout before the release is published.
    if (hre.network.name !== 'hardhat' || chainId !== 31337) checkBytecode(artifact.bytecode);

    const read = async (name: string) => {
        const { address, abi } = await deployments.get(name);
        // ethers preserves the input casing, but the wallet and ABI-decoded addresses use checksums.
        return new Contract(utils.getAddress(address), abi, provider);
    };
    const legacy = await read('LegacyLiquidityProtection6');
    const registry = await read('ContractRegistry');
    const store = await read('LiquidityProtectionStore');
    const wallet = await read('LiquidityProtectionWallet');
    const settings = await read('LiquidityProtectionSettings');
    const stats = await read('LiquidityProtectionStats');
    const system = await read('LiquidityProtectionSystemStore');
    const governance = await read('BNTGovernance');
    const roles: Array<[Contract, string, string]> = [
        [governance, 'BNTGovernance', 'ROLE_MINTER'],
        [stats, 'LiquidityProtectionStats', 'ROLE_OWNER'],
        [system, 'LiquidityProtectionSystemStore', 'ROLE_OWNER']
    ];

    const problems: string[] = [];
    if ((await legacy.owner()) !== account) problems.push('deployerV2 must own LegacyLiquidityProtection6');
    if ((await registry.owner()) !== account) problems.push('deployerV2 must own ContractRegistry');
    if (
        (await registry.addressOf(key)) !== legacy.address ||
        utils.getAddress((await deployments.get('LiquidityProtection')).address) !== legacy.address
    ) {
        problems.push('Registry or deployment records differ from the expected start of upgrade 67');
    }
    if ((await store.owner()) !== legacy.address || (await wallet.owner()) !== legacy.address) {
        problems.push('Legacy contract must own both store and wallet');
    }
    for (const [contract, name, role] of roles) {
        const admin = await contract.getRoleAdmin(utils.id(role));
        if (!(await contract.hasRole(admin, account))) problems.push('Missing admin for ' + name + '.' + role);
    }
    const nonce = await provider.getTransactionCount(account, 'latest');
    if ((await provider.getTransactionCount(account, 'pending')) !== nonce)
        problems.push('Pending deployerV2 transaction');
    if (problems.length) throw new Error(problems.join('\n'));

    const address = utils.getContractAddress({ from: account, nonce });
    const next = new Contract(address, artifact.abi, provider);
    const args = [
        (await deployments.get('MasterVault')).address,
        settings.address,
        store.address,
        stats.address,
        system.address,
        wallet.address,
        governance.address,
        (await deployments.get('VBNTGovernance')).address
    ];

    // Reconstruct the expected payloads independently of the deployment script.
    const steps: Plan['steps'] = [
        async () => ({
            title: 'Deploy LiquidityProtection',
            data: utils.hexConcat([artifact.bytecode, next.interface.encodeDeploy(args)]),
            details: [
                'New address ' + address,
                'Bytecode hash ' + utils.keccak256(artifact.bytecode),
                ...args.map((arg, i) => next.interface.deploy.inputs[i].name + ' ' + arg)
            ]
        })
    ];
    const call = (contract: Contract, title: string, method: string, ...params: (string | boolean)[]) =>
        steps.push(async () => ({
            title,
            to: contract.address,
            data: contract.interface.encodeFunctionData(method, params),
            details: [method + '(' + params.join(', ') + ')']
        }));

    call(legacy, 'Pause withdrawals on the old contract', 'enableRemoving', false);
    steps.push(async () => {
        // Read after the freeze so a last-minute withdrawal cannot stale the seed.
        const pools: string[] = [];
        const values: string[] = [];
        for (const pool of await settings.poolWhitelist()) {
            const amount: BigNumber = await legacy.totalPositionsValue(pool);
            if (!amount.isZero()) {
                pools.push(pool);
                values.push(amount.toString());
            }
        }
        return {
            title: 'Seed values for ' + pools.length + ' pools',
            to: address,
            data: next.interface.encodeFunctionData('setTotalPositionsValueMultiple', [pools, values]),
            details: pools.map((pool, i) => pool + '  ' + values[i])
        };
    });
    for (const [contract, name, role] of roles) {
        call(contract, 'Grant ' + name + ' ' + role, 'grantRole', utils.id(role), address);
    }
    call(legacy, 'Transfer store ownership', 'transferStoreOwnership', address);
    call(next, 'Accept store ownership', 'acceptStoreOwnership');
    call(legacy, 'Transfer wallet ownership', 'transferWalletOwnership', address);
    call(next, 'Accept wallet ownership', 'acceptWalletOwnership');
    call(next, 'Enable withdrawals on the new contract', 'enableRemoving', true);
    call(registry, 'Register new LiquidityProtection', 'registerAddress', key, address);
    for (const [contract, name, role] of roles) {
        call(contract, 'Revoke old ' + name + ' ' + role, 'revokeRole', utils.id(role), legacy.address);
    }

    const verify = async () => {
        if (
            (await registry.addressOf(key)) !== address ||
            (await store.owner()) !== address ||
            (await wallet.owner()) !== address ||
            (await next.owner()) !== account
        ) {
            throw new Error('Ownership or registry verification failed');
        }
        for (const [contract, name, role] of roles) {
            if (
                !(await contract.hasRole(utils.id(role), address)) ||
                (await contract.hasRole(utils.id(role), legacy.address))
            ) {
                throw new Error('Role verification failed on ' + name);
            }
        }
    };
    return { account, chainId, nonce, steps, verify };
}
