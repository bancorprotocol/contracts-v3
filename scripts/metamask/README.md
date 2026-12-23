# MetaMask for liquidity protection upgrade 000067

Use Node 18 or later and the repository's installed dependencies. These commands use a separate Hardhat config. The normal `yarn deploy:mainnet` command keeps its original account configuration.

## Before signing

1. Publish and pin the patched `@bancor/contracts-solidity` release. The committed 0.7.15 package lacks the cap. Build from a clean checkout because local sources under `contracts/legacy-v2/` can take precedence. Both the rehearsal and mainnet preflight check the creation bytecode against the reviewed build from `contracts-solidity` commit `bbdc2e8d`. Investigate any mismatch before changing the hash in `upgrade.ts`.
2. Run `yarn test:metamask`. This uses in-memory Hardhat, local test contracts and a simulated wallet. It exercises all 15 steps, lowercase deployment records, retries and replacements. Only the in-memory tests allow the older artifact so the bridge can be tested before publication.
3. Select the [Trezor hardware account](https://trezor.io/guides/third-party-wallet-apps/ethereum-evm-apps/connect-meta-mask-to-your-trezor) for `deployerV2` in MetaMask. Never type recovery words into the browser. Turn off [Smart Transactions](https://support.metamask.com/manage-crypto/transactions/smart-transactions/) for this run so independent observers can follow pending transactions. Avoid using the same account elsewhere until verification finishes.
4. Optionally run `yarn connect:metamask` on Ethereum mainnet. Open the private link and connect the account. This only checks the address and network. It cannot verify the device or request signatures. Press Ctrl+C to exit or wait five minutes.

## Rehearse on chain 313370

**Use only `yarn rehearse:metamask` for a fork.** MetaMask broadcasts through its own RPC. Pointing a mainnet command at a fork with chain ID 1 can result in real mainnet transactions.

-   Install Foundry (`anvil` and `cast`), Bash, `tar` and `lsof`. Set `FORK_URL` in the shell to a trusted Ethereum mainnet RPC that can serve fork state. Prefer a dedicated endpoint. The launcher leaves the repository's `.env` out of the temporary workspace.
-   Run `yarn rehearse:metamask --check` to test setup without a wallet. Each invocation starts a disposable Anvil fork, funds test accounts locally, simulates the two ownership transfers if needed and checks the upgrade using temporary deployment records. It discards the fork and workspace on exit.
-   Run `yarn rehearse:metamask` for a fresh rehearsal. While it runs, configure or select a MetaMask network with RPC `http://127.0.0.1:8557`, chain ID **313370**, and currency ETH. Use the private browser link printed by Hardhat. Confirm the page shows **Local rehearsal · 313370** and verify the network in MetaMask before each approval. Never switch to mainnet to get past a rehearsal error.
-   Rehearse all 15 steps with the actual extension and device. Check the final verification in the terminal. Rehearsal does not grant any privileges on mainnet.

## Check and run on Ethereum mainnet

1. Set `ETHEREUM_PROVIDER_URL` to a trusted dedicated **HTTPS** Ethereum RPC. It must support `web3_clientVersion`, full blocks and recent historical transaction counts. Use a provider with capacity for repeated pool reads and gas estimation. Keep the URL out of the browser and logs.
2. Run `yarn deploy:metamask --check` for a read-only preflight. It checks chain ID 1, bytecode, registry, ownership, role administration, deployment records and pending nonce. It exits before starting a wallet session. `deployerV2` must already own both `LegacyLiquidityProtection6` and `ContractRegistry` and have the required role administration privileges. Complete any ownership transfers and acceptances separately, then repeat the check.
3. **`yarn deploy:metamask` requests real mainnet transactions.** Run it only when ready to finish the migration. Keep the terminal open. Open its private loopback link in the MetaMask browser, select Ethereum mainnet and connect the same account. Verify each step against the terminal, MetaMask and Trezor. Keep the link private. The page clears its URL fragment on load, so use the terminal link again if you reload.

## What happens during a run

The task maps `deployer` to `deployerV2` and runs deployment tag 67. The bridge accepts only the 15 expected zero-ETH transactions in order. It derives the new address from the starting nonce and reads pool values again after the freeze. Before each wallet request it checks the account, network, pending nonce on Hardhat's RPC and the hash of the same block through both RPCs. If one RPC is behind, wait for it to catch up before reviewing again.

-   **Rejected or expired review.** An unclaimed review expires after ten minutes. Expiry, a failed wallet check before submission or [explicit rejection (4001)](https://eips.ethereum.org/EIPS/eip-1193#provider-errors) offers the same step again with a fresh review ID. Click to review again. The bridge never resends automatically. Once the wallet request is open, it can remain pending indefinitely.
-   **Trezor cancellation or disconnect.** MetaMask can return a [generic error](https://github.com/MetaMask/core/blob/d54cccb8e2ddd99604e5fb64251e36e6cf3fbc35/packages/transaction-controller/src/lifecycle/finish.ts#L33-L46) without a hash. The same step remains available. Reconnect the device and check MetaMask activity and receipts. Only tick the retry box if you know you did not sign and there is no pending or mined transaction for that nonce. The bridge checks both RPCs again before opening MetaMask. Verify the same nonce in MetaMask because a [custom nonce can override the requested one](https://github.com/MetaMask/core/blob/d54cccb8e2ddd99604e5fb64251e36e6cf3fbc35/packages/transaction-controller/src/utils/nonce.ts#L20-L53). If you already signed or are unsure, leave the session open and reconcile the transaction before continuing.
-   **Lagging nonce.** During deployment the bridge polls Hardhat's RPC every two seconds for up to one minute if the deployer's `latest` or `pending` count falls below the planned nonce. It continues only on an exact match. A higher nonce, a wrong chain, an invalid response or a timeout stops the run before signing.
-   **Speed up.** MetaMask controls fees. The bridge waits for a successful mined receipt and returns the mined hash to Hardhat. A replacement must match the sender, nonce, destination or contract creation, calldata, chain and ETH value. A cancellation or changed payload stops the run. The terminal records the verified replacement hash. The page lists the original wallet response.
-   **Slow RPC.** The bridge config sets Hardhat's HTTP timeout to 120 seconds and retries transient reads up to five times with increasing delays. After MetaMask returns a hash, the bridge polls for mining for 30 minutes. Slow requests, retries and subsequent confirmation waits can extend the overall time.

## If interrupted

**Step 2 pauses withdrawals. Step 11 enables them on the new contract.** A lost connection, failed transaction, uncertain wallet response or persistent RPC outage can leave a partial upgrade. In particular, after step 8 the new contract owns the store and the old contract still owns the wallet.

Keep the session open if possible. Check outstanding prompts, wallet activity, original and replacement hashes, receipts, ownership, roles, registry and deployment records before further action. A pending wallet request can still broadcast after the session closes. Verification after broadcast cannot undo a transaction. There is no automatic rollback or restart from a partial deployment. Do not blindly rerun the deployment or restore an old deployment record.
