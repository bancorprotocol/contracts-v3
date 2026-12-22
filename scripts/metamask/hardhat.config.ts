import { NamedAccounts } from '../../data/named-accounts';
import config from '../../hardhat.config';
import Logger from '../../utils/Logger';
import { openBrowserSession } from './browser';
import { walletProvider } from './provider';
import { prepareUpgrade } from './upgrade';
import { task } from 'hardhat/config';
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

task('metamask-upgrade', 'Review the liquidity protection upgrade in MetaMask')
    .addFlag('check', 'Only check mainnet permissions, deployment records and bytecode')
    .setAction(async ({ check }, hre) => {
        if (hre.network.name !== 'mainnet') throw new Error('Expected mainnet');
        await hre.run('compile');
        const { deployer, deployerV2 } = await hre.getNamedAccounts();
        if (deployer !== deployerV2 || deployerV2 !== NamedAccounts.deployerV2.mainnet) {
            throw new Error('Expected deployerV2');
        }
        const plan = await prepareUpgrade(hre, deployerV2, 1);
        Logger.log('Preflight passed for ' + deployerV2 + ' on Ethereum mainnet. Next nonce ' + plan.nonce);
        if (check) return;

        const session = await openBrowserSession(deployerV2, plan.chainId);
        const original = hre.network.provider;
        try {
            const wallet = walletProvider(original, plan, session.prompt);
            hre.network.provider = wallet.provider;
            Logger.log('Open this private link in your MetaMask browser. Keep it private until the task exits.');
            Logger.log(session.link);
            await hre.run('deploy', { tags: '67', noCompile: true });
            await wallet.verify();
            Logger.log('Verified registry, ownership and roles for upgrade 67.');
        } finally {
            hre.network.provider = original;
            session.close();
        }
    });

// Only this config maps the deployment script's "deployer" to the Trezor account.
export default {
    ...config,
    paths: { ...config.paths, root: path.resolve(__dirname, '../..') },
    namedAccounts: { ...config.namedAccounts, deployer: { mainnet: NamedAccounts.deployerV2.mainnet, hardhat: 0 } }
};
