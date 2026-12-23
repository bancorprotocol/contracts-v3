import { checkWallet, requestTransaction } from './wallet.mjs';

const $ = (id) => document.getElementById(id);
const token = location.hash.slice(1);
history.replaceState(null, '', '/');
const action = $('action');
const confirmRetry = $('confirmRetry');
let wallet;
let connected = false;
let busy = false;
let stopped = false;
let session;
let current;
let lastId;

window.addEventListener('eip6963:announceProvider', ({ detail }) => {
    if (!wallet && detail.info.rdns === 'io.metamask') wallet = detail.provider;
});
window.dispatchEvent(new Event('eip6963:requestProvider'));

async function api(path, body = {}) {
    const response = await fetch('/' + path, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    if (!response.ok) throw new Error('Session unavailable. Check the Hardhat terminal.');
    return response.json();
}

function status(message, error = false) {
    $('status').textContent = message;
    $('status').classList.toggle('error', error);
}

function render() {
    const ready = current && !current.claimed && current.id !== lastId;
    const retry = connected && ready && current.confirmRetry;
    $('retry').hidden = !retry;
    action.disabled = busy || stopped || !session || (connected && !ready) || (retry && !confirmRetry.checked);
    action.textContent = !connected ? 'Connect MetaMask' : ready ? 'Review in MetaMask' : 'Waiting for Hardhat';
    $('review').hidden = !connected || !ready;
    if (connected && ready) {
        $('counter').textContent = 'Step ' + current.index + ' of ' + current.total;
        $('progress').max = current.total;
        $('progress').value = current.index - 1;
        $('title').textContent = current.title;
        $('destination').textContent = current.tx.to || 'Contract creation';
        $('nonce').textContent = Number(current.tx.nonce);
        $('gas').textContent = current.tx.gas ? Number(current.tx.gas).toLocaleString() : 'Estimated by MetaMask';
        $('details').textContent = current.details.join('\n');
        $('data').textContent = current.tx.data;
    }
}
confirmRetry.onchange = render;

async function poll() {
    if (stopped) return;
    if (!busy) {
        try {
            const state = await api('state');
            if (!busy) {
                if (!session) {
                    session = state;
                    $('network').textContent =
                        state.chainId === 1 ? 'Ethereum mainnet' : 'Local rehearsal · ' + state.chainId;
                    $('address').textContent = state.account;
                    if (state.connectOnly) {
                        $('counter').textContent = 'Connection check';
                        $('progress').hidden = true;
                        $('help').textContent =
                            'This check only reads your selected address and network. No signatures or transactions.';
                    }
                    status('Connect the hardware account shown above.');
                }
                if (state.current?.id !== current?.id || state.current?.claimed !== current?.claimed) {
                    confirmRetry.checked = false;
                    current = state.current;
                    if (connected && current)
                        status(
                            current.claimed
                                ? 'Already claimed. Check MetaMask.'
                                : current.notice || 'Review this transaction.',
                            !!current.notice
                        );
                }
                render();
            }
        } catch {
            if (!busy) {
                stopped = true;
                action.disabled = true;
                status('Session closed. Check the Hardhat terminal for the final outcome.');
            }
        }
    }
    if (!stopped) setTimeout(poll, 1200);
}

action.onclick = async () => {
    if (busy || stopped) return;
    busy = true;
    action.disabled = true;
    const step = current;
    let claimed = false;
    try {
        if (!connected) {
            if (!wallet && window.ethereum?.isMetaMask) wallet = window.ethereum;
            if (!wallet) throw new Error('Open the terminal link in a browser with the MetaMask extension.');
            await wallet.request({ method: 'eth_requestAccounts' });
            await checkWallet(wallet, session);
            if (session.connectOnly) {
                stopped = true;
                action.hidden = true;
                status('Account and network match. Close this page and press Ctrl+C in the terminal.');
                return;
            }
            connected = true;
            status(step?.notice || (step ? 'Review this transaction.' : 'Waiting for Hardhat…'), !!step?.notice);
            return;
        }
        await checkWallet(wallet, session);
        status('Checking the network and deployer nonce…');
        const checkpoint = await api('claim', { id: step.id, confirmRetry: confirmRetry.checked });
        claimed = true;
        lastId = step.id;
        status('Confirm in MetaMask and on the device.');
        const { hash, error, message } = await requestTransaction(
            wallet,
            session,
            step.tx,
            checkpoint,
            step.confirmRetry
        );
        if (hash) {
            const item = document.createElement('li');
            item.textContent = step.title + ' · ' + hash;
            $('receipts').append(item);
        }
        await api('result', { id: step.id, hash, error });
        if (error) {
            status(message, true);
            return;
        }
        $('progress').value = step.index;
        status('Submitted. Waiting for Hardhat to verify the transaction.');
    } catch (error) {
        if (claimed) stopped = true;
        status(
            (error.message || 'Wallet error') +
                (claimed ? ' Check wallet activity and the terminal. Do not retry.' : ''),
            true
        );
    } finally {
        busy = false;
        render();
    }
};
poll();
