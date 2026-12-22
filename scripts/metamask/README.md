# MetaMask for liquidity protection upgrade 000067

Use the repository's existing dependencies and Node 18 or later. These commands use a separate Hardhat config. The normal `yarn deploy:mainnet` command still uses the original account configuration.

## Check the connection

Run `yarn connect:metamask` and open the private terminal link in the browser profile with the MetaMask extension. Choose the [Trezor hardware account](https://trezor.io/guides/third-party-wallet-apps/ethereum-evm-apps/connect-meta-mask-to-your-trezor) for `deployerV2` and select Ethereum mainnet. Never type your Trezor recovery words into the browser.

The page checks the selected address and chain via the extension. It cannot queue transactions in this mode. This checks account selection only. It cannot prove which device controls the address. Press Ctrl+C to exit or wait five minutes for the local server to close.

## Test and preflight

- `yarn test:metamask` runs the real upgrade script on in-memory Hardhat with locally deployed test contracts and a simulated wallet. It tests a nonzero pool value and a zero entry, contract creation, the ownership handover and role changes. The test can exercise the transport with the older npm artifact before the release is available.
- Set `ETHEREUM_PROVIDER_URL` to a trusted Ethereum mainnet RPC in your environment. Use the regular RPC URL. The bridge keeps it out of the browser.
- Run `yarn deploy:metamask --check` for a read-only preflight. It checks the selected creation bytecode against the reviewed build from `contracts-solidity` commit `bbdc2e8d`, the chain, registry, owners, role administrators, deployment records and pending nonce. It exits before starting a wallet session.
- The committed npm pin 0.7.15 lacks the cap. Pin the patched release and verify a clean build. Local sources under `contracts/legacy-v2/` can take precedence over the npm artifact. If the hash changes, review the actual compiler input and resulting build before changing the pin in `upgrade.ts`.
- Both the current LiquidityProtection and ContractRegistry must already be owned by `deployerV2`. Ownership acceptance is separate from this deployment. Rehearse on a disposable fork with your actual hardware before mainnet.

## Run the upgrade

**This command requests real mainnet transactions.** Run `yarn deploy:metamask` only when ready to complete the migration. Keep the terminal open. Open its private loopback link, connect the same account, then review each step in the page, MetaMask and on the Trezor. Keep the link private. The page clears the URL fragment on load, so use the terminal link again if you reload.

The task maps `deployer` to `deployerV2` for this config and requests deployment tag 67. The bridge accepts only the 15 expected zero-ETH transactions in order. It derives the new contract address from the starting nonce. Avoid using the same account elsewhere during the run. The pool values are read again after the freeze. MetaMask controls transaction submission and fees. Each review expires after ten minutes.

The local HTTP server binds to 127.0.0.1 on a random port. It serves the page, checks the session token and origin, and allows one claim per request. Hardhat sends reads directly to its configured RPC and checks the submitted transaction against the plan before proceeding. This verification happens **after broadcast** and cannot undo a transaction. The terminal reports the final registry, ownership and role checks.

## If interrupted

The upgrade consists of separate transactions. Step 2 pauses withdrawals and step 11 enables them on the new contract. A rejection, timeout or lost connection can leave the migration partially complete. Cancel any outstanding wallet prompts, check wallet activity, transaction hashes and receipts on the network, and reconcile deployment records and contract state before taking further action. A pending MetaMask request can still broadcast after the local session closes. There is no automatic resend, rollback or resume. Do not blindly rerun the deployment.
