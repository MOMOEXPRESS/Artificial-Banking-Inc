# Account transfers — first release

Billing → Social provides per-contact Send actions and Transfer options for external wallets/receiving. It sends **test USDC on Base Sepolia only** from the
account treasury's unallocated balance. Workspace funds must first be returned
to the account treasury using the existing allocation controls. Receiving funds
land in the recipient's account treasury; no workspace is allocated automatically.

## Recipients and privacy

An account owner can share an ABI receiving code from Social → Transfer options → Receive from an
ABI friend. It is a signed, 30-day account reference, not a credential and not an
email lookup. The server resolves it to the active account and its current
receiving address. Contacts are private to the sender's account, limited to 100,
and can be renamed, refreshed with a new code, or removed. Recent recipients
retain their ABI code when applicable and show the ten most recent entries.
External recipients require an explicit Base Sepolia address; zero/self addresses,
other networks and other assets are refused. There is no cross-chain bridge.

## Review and settlement

The owner reviews recipient identity/address, amount, network and the need for
test ETH for network fees. `/v1/guardian/transfers/preview` issues a signed review
bound to the sender, recipient and amount for five minutes. It never sends funds.
Confirmation uses `/v1/guardian/treasury/withdraw` with `transferReview` and inherits
its existing balances, freeze/blocklist/allowlist, spending, approval and custody
checks. The review cannot override the destination or asset. Its deterministic
idempotency key prevents a repeated confirmation from broadcasting twice.

Policy-routed approvals are shown under Transfers awaiting approval; owners can
review/approve/decline through the existing treasury-move resolution endpoint.
Quorum and authenticated voter rules remain unchanged. Broadcast uncertainty is
not a success or a clean failure: the same review remains available to check,
even after its preparation expiry, and a pending account draft cannot silently
be replaced by another agent request. Confirmed recovery results can be read
without resending. Recent recipient records never credit an account.

Recipient credit comes from existing on-chain deposit detection and log-index
idempotency. A successful sender receipt does not fabricate a recipient credit;
its sync must observe the deposit. Confirming transfers remain visible separately.

## Ask ABI

An owner can ask, for example, “Send 10 USDC to Alex” after saving Alex as a
contact, or supply an external Base Sepolia address/ABI code. The
`prepare_transfer` tool creates the same short-lived draft and points to Billing
→ Social → Transfer options for review. It has no execution capability. Other roles cannot
prepare account-treasury transfers. Model/voice consent and the existing model
configuration still apply. The generic agent payment APIs are unchanged.

## Operational constraints

`ABI_KEY_PEPPER` signs receiving references and review tokens; never send it to
a browser or provider. The new SQLite contact/recent/draft tables live alongside
the existing ledger in the same Durable Object. There are no custody-key changes,
ledger migrations, speculative credits, mainnet activation or new email sends.
API and UI tests use controlled chain fixtures; they do not prove a live transfer
between user-owned accounts. An actual testnet send still requires an owner's
specific recipient, amount and final confirmation.

## Social discovery

Every account gets a stable `abi_` public ID when Social is first opened. Searching
requires a full ID or complete email; there is no prefix/email directory. Email
lookup defaults off and must be explicitly enabled by an owner of the receiving
account. Only an active, verified, non-disabled owner's exact email matches.
Results expose account name, public ID and receiving code only, never email,
balances, memberships or custody data. Searches require owner authorization and
are limited to 20 per minute per sending account, persisted in SQLite. An owner
can turn email discovery off without changing their public ID or saved contacts.
