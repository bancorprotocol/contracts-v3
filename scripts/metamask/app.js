'use strict';

const $ = (id) => document.getElementById(id);
const token = location.hash.slice(1);
history.replaceState(null, '', '/');
const action = $('action');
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

async function checkWallet() {
    const chain = await wallet.request({ method: 'eth_chainId' });
    const accounts = await wallet.request({ method: 'eth_accounts' });
    if (Number(chain) !== session.chainId) throw new Error('Select the network shown above in MetaMask.');
    if (accounts[0]?.toLowerCase() !== session.account.toLowerCase()) {
        throw new Error('Select the deployerV2 hardware account in MetaMask.');
    }
}

function render() {
    const ready = current && !current.claimed && current.id !== lastId;
    action.disabled = busy || stopped || !session || (connected && !ready);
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
                if (state.current?.id !== current?.id) {
                    current = state.current;
                    if (connected && current)
                        status(current.claimed ? 'Already claimed. Check MetaMask.' : 'Review this transaction.');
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
    let hash;
    try {
        if (!connected) {
            if (!wallet && window.ethereum?.isMetaMask) wallet = window.ethereum;
            if (!wallet) throw new Error('Open the terminal link in a browser with the MetaMask extension.');
            await wallet.request({ method: 'eth_requestAccounts' });
            await checkWallet();
            if (session.connectOnly) {
                stopped = true;
                action.hidden = true;
                status('Account and network match. Close this page and press Ctrl+C in the terminal.');
                return;
            }
            connected = true;
            status(step ? 'Review this transaction.' : 'Waiting for Hardhat…');
            return;
        }
        await checkWallet();
        await api('claim', { id: step.id });
        claimed = true;
        lastId = step.id;
        await checkWallet();
        status('Confirm in MetaMask and on the device.');
        hash = await wallet.request({ method: 'eth_sendTransaction', params: [step.tx] });
        const item = document.createElement('li');
        item.textContent = step.title + ' · ' + hash;
        $('receipts').append(item);
        await api('result', { id: step.id, hash });
        $('progress').value = step.index;
        status('Submitted. Waiting for Hardhat to verify the transaction.');
    } catch (error) {
        if (claimed) {
            stopped = true;
            if (!hash) {
                await api('result', { id: step.id, error: error.code === 4001 ? 'rejected' : 'failed' }).catch(
                    () => {}
                );
            }
        }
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
