export async function checkWallet(wallet, session) {
    const chain = await wallet.request({ method: 'eth_chainId' });
    const accounts = await wallet.request({ method: 'eth_accounts' });
    if (Number(chain) !== session.chainId) throw new Error('Select the network shown above in MetaMask.');
    if (accounts[0]?.toLowerCase() !== session.account.toLowerCase()) {
        throw new Error('Select the deployerV2 hardware account in MetaMask.');
    }
}

// Claiming only gives the page permission to ask the wallet once. A failed
// network check happens before dispatch, so it is safe to offer the step again.
export async function requestTransaction(wallet, session, tx, checkpoint, retry = false) {
    let dispatched = false;
    try {
        await checkWallet(wallet, session);
        const block = await wallet.request({ method: 'eth_getBlockByNumber', params: [checkpoint.number, false] });
        if (!block || block.number !== checkpoint.number || !block.hash || block.hash !== checkpoint.hash) {
            throw new Error('MetaMask and Hardhat disagree on the latest Hardhat block. Check both RPCs.');
        }
        if (retry) {
            // A wallet may know about a pending send before the independent Hardhat RPC does.
            const nonce = await wallet.request({
                method: 'eth_getTransactionCount',
                params: [session.account, 'pending']
            });
            if (nonce == null || Number(nonce) !== Number(tx.nonce)) {
                throw new Error('MetaMask reports a different pending nonce. Check wallet activity.');
            }
        }
        await checkWallet(wallet, session);
        dispatched = true;
        const hash = await wallet.request({ method: 'eth_sendTransaction', params: [tx] });
        if (!/^0x[0-9a-f]{64}$/i.test(hash)) throw new Error('Missing transaction hash.');
        return { hash };
    } catch (cause) {
        const error = !dispatched ? 'preflight' : cause?.code === 4001 ? 'rejected' : 'failed';
        return { error, message: cause?.message || 'Wallet error' };
    }
}
