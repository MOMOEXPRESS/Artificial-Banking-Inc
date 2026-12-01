# Testnet wallet flow

The supported execution treasury uses native Circle USDC on Base Sepolia (chain ID 84532). An EVM address alone does not identify a network or token. Polygon Amoy, Ethereum Sepolia, unrelated tokens and other receiving addresses do not fund this ledger.

## Receipt and indexing

The receiving profile verifies that the custody provider's execution address matches the account's stored vault. Deposit reads verify the RPC chain ID and accept confirmed, nonremoved USDC Transfer logs for that exact contract and recipient. Each transaction hash/log index credits the ledger once. The on-chain token balance is a reconciliation input, never a shortcut for inventing deposits.

The default Base Sepolia reader uses PublicNode's verified 50,000-block log range. Other configured readers retain a conservative range and learn stricter limits from RPC errors. The scanner preserves its contiguous historical cursor and reserves a bounded read for the recent confirmed window when history is behind. A recent read never advances the historical cursor past a gap. This fixes long backlogs that previously made a new deposit wait behind millions of blocks.

Normal authorized balance polling also syncs deposits, coalesced per active account for 20 seconds. Session requests only trigger this for an account whose owner membership was verified; they do not scan every tenant. The background sweep retains a shared RPC budget and round-robin progress. Wrong-network and RPC failures do not credit funds, clear a real balance to zero or claim a clean synchronization.

The receiving profile also reports the native ETH balance. A zero balance shows a Base Sepolia ETH faucet link and explains that direct on-chain transfers need gas; internal allocations do not. Unknown RPC results remain unknown. A positive native balance does not replace the transfer route’s fee estimate or gas check.

## Allocation and spending

General's existing funding account is the account treasury. The allocation selector names that alias explicitly. Treasury-to-General would be a self-transfer; another workspace can return available funds to Account treasury (General). No wallet or journal is migrated to create a duplicate balance.

An allocation moves existing ledger funds between accounts, subject to owner authority, approval thresholds, holds and idempotency. It does not create an on-chain transfer or raise spending limits. Card detail shows the actual allocation separately from remaining agent spending capacity and the daily cap. Frozen cards/accounts have zero spending capacity; pending authorizations that have not yet installed their ledger hold still reserve capacity.

The card, picker and allocation form share the workspace balance snapshot. Workspace balances refresh every 15 seconds and the receiving/sync profile every 20 seconds while visible. Completed mutations refresh workspace balances and transaction history together. Late responses from a previous account cannot replace the selected account's state. Failed refreshes identify the last recorded values.

Billing describes posted deposits and internal allocations, with explorer links where the chain is known. A newly credited deposit creates one in-app notification linking to Billing. Existing payment and uncertain-settlement recovery rules remain in force.

## Historical test accounting

The receiving profile reports the on-chain balance, ledger expectation and existing historical test adjustment separately. Old simulated payments can have reduced the recorded balance without moving tokens; old simulated credits can have increased it without a deposit. These records are preserved and explained. This release does not rewrite old payments, create a fictitious deposit, consolidate older addresses or activate mainnet.

## Verification

The isolated JSON-RPC/HTTP/SQLite test covers ordinary balance polling detecting a deposit, treasury credit, idempotent retry, workspace allocation, a binding daily card limit, balanced journals, one deposit notification and rejection of the wrong RPC network. Scanner regressions cover a multi-million-block backlog and replay without skipping history. Existing API suites cover shared limits, approval thresholds, holds, refunds, x402/MPP, custody authorization and uncertain settlement recovery.

Browser fixtures exercise allocation, return selection, automatic receipt/history updates, unchanged daily caps, and responsive layouts at 1440, 390 and 320 pixels. These fixtures are removed before the production build. They establish interface behavior, not a real purchase. Production evidence must separately verify the actual credited transaction, ledger and deployed revision; no production test user or payment is created.
