import { NamedAccounts } from '../../data/named-accounts';
import config from '../../hardhat.config';
import Logger from '../../utils/Logger';
import { openBrowserSession } from './browser';
import { walletProvider } from './provider';
import { readProvider } from './rpc';
import { prepareUpgrade } from './upgrade';
import { realpathSync } from 'fs';
import { task } from 'hardhat/config';
import type { HardhatRuntimeEnvironment } from 'hardhat/types';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';

task('metamask-connect', 'Check the extension account and network without sending transactions').setAction(async () => {
    const session = await openBrowserSession(NamedAccounts.deployerV2.mainnet, 1, { connectOnly: true });
    Logger.log('Open the private link to check your account. No signing requests. Press Ctrl+C to exit.');
    Logger.log(session.link);
    try {
        await sleep(5 * 60_000);
    } finally {
        session.close();
    }
});

const rehearsal = process.env.METAMASK_REHEARSAL === '1';
const forkUrl = 'http://127.0.0.1:8557';
const forkChainId = 313370; // the same as in rehearse.sh
const root = path.resolve(__dirname, '../..');

async function runUpgrade(hre: HardhatRuntimeEnvironment, check: boolean, local: boolean) {
    if (hre.network.name !== 'mainnet' || !('url' in hre.network.config) || rehearsal !== local) {
        throw new Error('Use yarn rehearse:metamask for a fork or yarn deploy:metamask for mainnet');
    }
    const url = hre.network.config.url;
    if (local) {
        if (realpathSync(root) !== process.env.METAMASK_REHEARSAL_ROOT || url !== forkUrl) {
            throw new Error('Run the rehearsal in its disposable workspace');
        }
    } else if (new URL(url).protocol !== 'https:' || process.env.METAMASK_REHEARSAL_ROOT) {
        throw new Error('Use a dedicated mainnet HTTPS RPC. For local forks use yarn rehearse:metamask.');
    }
    const chainId = local ? forkChainId : 1;
    const original = hre.network.provider;
    const rpc = readProvider(original);
    hre.network.provider = rpc;
    try {
        const client = await rpc.send('web3_clientVersion');
        if (local ? !/anvil/i.test(client) : /anvil|hardhat|ganache|tenderly/i.test(client)) {
            throw new Error('Unexpected RPC client for this deployment mode');
        }
        await hre.run('compile');
        const { deployer, deployerV2 } = await hre.getNamedAccounts();
        if (deployer !== deployerV2 || deployerV2 !== NamedAccounts.deployerV2.mainnet) {
            throw new Error('Expected deployerV2');
        }
        const plan = await prepareUpgrade(hre, deployerV2, chainId);
        Logger.log('Preflight passed for ' + deployerV2 + ' on chain ' + chainId + '. Next nonce ' + plan.nonce);
        if (check) return;

        const session = await openBrowserSession(deployerV2, plan.chainId);
        try {
            const wallet = walletProvider(rpc, plan, session.prompt);
            hre.network.provider = wallet.provider;
            Logger.log('Open this private link in your MetaMask browser. Keep it private until the task exits.');
            Logger.log(session.link);
            await hre.run('deploy', { tags: '67', noCompile: true });
            await wallet.verify();
            Logger.log('Verified registry, ownership and roles for upgrade 67.');
        } finally {
            session.close();
        }
    } finally {
        hre.network.provider = original;
    }
}

task('metamask-upgrade', 'Review the liquidity protection upgrade in MetaMask')
    .addFlag('check', 'Only check mainnet permissions, deployment records and bytecode')
    .setAction(({ check }, hre) => runUpgrade(hre, check, false));

task('metamask-rehearse', 'Review the upgrade on a disposable fork')
    .addFlag('check', 'Check the fork without opening a signing session')
    .setAction(({ check }, hre) => runUpgrade(hre, check, true));

// Only this config maps the deployment script's "deployer" to the Trezor account.
export default {
    ...config,
    paths: { ...config.paths, root },
    networks: {
        ...config.networks,
        mainnet: { ...config.networks!.mainnet, chainId: rehearsal ? forkChainId : 1, timeout: 120_000 }
    },
    namedAccounts: { ...config.namedAccounts, deployer: { mainnet: NamedAccounts.deployerV2.mainnet, hardhat: 0 } }
};
