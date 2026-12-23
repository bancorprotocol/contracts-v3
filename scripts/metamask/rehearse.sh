#!/usr/bin/env bash
# Only Anvil receives FORK_URL. Hardhat, cast and the extension use a local chain with its own ID.
set -euo pipefail
umask 077
if [[ $# -gt 1 || ($# -eq 1 && $1 != --check) ]]; then
    echo "Usage: yarn rehearse:metamask [--check]" >&2
    exit 2
fi
: "${FORK_URL:?Set FORK_URL to a trusted mainnet RPC endpoint for Anvil to read from}"
repo=$(cd "$(dirname "$0")/../.." && pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/metamask-rehearsal.XXXXXXXX")
cleanup() {
    if [[ -n ${anvil_pid:-} ]]; then
        kill "$anvil_pid" 2>/dev/null || true
        wait "$anvil_pid" 2>/dev/null || true
    fi
    rm -rf -- "${work:?}"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

cd "$repo"
mkdir -p "$work/repo/deployments/mainnet/v2"
# Include current source edits, including a locally vendored build. Leave .env, build
# products, private configuration, pending transactions and unrelated data behind.
find contracts components data deploy/scripts deployments/mainnet/types scripts/metamask test utils -type f \
    \( -name '*.ts' -o -name '*.sol' -o -name '*.css' -o -name '*.html' -o -name '*.mjs' -o -name 'app.js' \) -print0 |
    tar -cf - --null -T - | tar -xf - -C "$work/repo"
cp hardhat.config.ts package.json tsconfig.json "$work/repo/"
cp deployments/mainnet/*.json deployments/mainnet/.migrations.json "$work/repo/deployments/mainnet/"
cp deployments/mainnet/v2/*.json "$work/repo/deployments/mainnet/v2/"
ln -s "$repo/node_modules" "$work/repo/node_modules"
cd "$work/repo"
root=$(pwd -P)
url=http://127.0.0.1:8557
# Trezor lists 31337 as a GoChain testnet, and firmware before 2.9.1 refuses to sign for it with an Ethereum
# account ("Forbidden key path"). It allows Ethereum accounts on chain IDs it does not know, such as this one.
chain_id=313370
printf '%s\n' "$chain_id" > deployments/mainnet/.chainId

# Resolve the upstream alias inside Anvil so an RPC key in the URL stays out of argv.
printf '%s\n' '[rpc_endpoints]' 'forksrc = "${FORK_URL}"' > foundry.toml
env -i PATH="$PATH" HOME="$HOME" FORK_URL="$FORK_URL" anvil --fork-url forksrc --host 127.0.0.1 \
    --port 8557 --chain-id "$chain_id" --accounts 0 --block-time 2 --silent --no-cors > "$work/anvil.log" 2>&1 &
anvil_pid=$!
unset FORK_URL
local_cast() {
    env -i PATH="$PATH" HOME="$HOME" ETH_RPC_URL="$url" cast "$@"
}
echo "Starting a disposable Anvil fork at $url (chain $chain_id)…"
for _ in {1..90}; do
    kill -0 "$anvil_pid" 2>/dev/null || break
    if lsof -nP -a -p "$anvil_pid" -iTCP:8557 -sTCP:LISTEN >/dev/null; then break; fi
    sleep 1
done
if ! lsof -nP -a -p "$anvil_pid" -iTCP:8557 -sTCP:LISTEN >/dev/null ||
   [[ $(local_cast chain-id) != "$chain_id" ]]; then
    echo "Could not start the private fork. Check FORK_URL, Anvil and availability of port 8557." >&2
    exit 1
fi

# Stage the two ownership handovers on this fork only. No private keys are required.
deployer=$(node -r ts-node/register/transpile-only -p "require('./data/named-accounts').NamedAccounts.deployerV2.mainnet")
fork_call() {
    local sender=$1
    shift
    local_cast rpc anvil_impersonateAccount "$sender" >/dev/null
    local_cast send --chain "$chain_id" --unlocked --from "$sender" "$@" >/dev/null
    local_cast rpc anvil_stopImpersonatingAccount "$sender" >/dev/null
}
local_cast rpc anvil_setBalance "$deployer" 0x8AC7230489E80000 >/dev/null
for name in LegacyLiquidityProtection6 ContractRegistry; do
    target=$(node -p "require('./deployments/mainnet/v2/$name.json').address")
    owner=$(local_cast call "$target" 'owner()(address)')
    if [[ $owner != "$deployer" ]]; then
        echo "Simulating $name ownership transfer on chain $chain_id"
        local_cast rpc anvil_setBalance "$owner" 0x8AC7230489E80000 >/dev/null
        fork_call "$owner" "$target" 'transferOwnership(address)' "$deployer"
        fork_call "$deployer" "$target" 'acceptOwnership()'
    fi
done
local_cast rpc evm_mine >/dev/null
echo "Use $url and chain ID $chain_id in MetaMask for this rehearsal."
env -i PATH="$PATH" HOME="$HOME" ETHEREUM_PROVIDER_URL="$url" METAMASK_REHEARSAL=1 \
    METAMASK_REHEARSAL_ROOT="$root" node_modules/.bin/hardhat --config scripts/metamask/hardhat.config.ts \
    --network mainnet metamask-rehearse "$@"
