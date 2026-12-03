# ABI contacts

Adding an ABI account sends an in-app contact request. The sender retains a private
contact; the recipient can accept or decline. Acceptance saves both accounts as
contacts atomically and notifies the sender. This does not grant account access,
spending permissions, or authorize a transfer. Existing one-way contacts become
pending requests when either account loads Social; existing mutual contacts remain
mutual. Notifications stay in-app. Social refreshes on visibility and every 15 seconds.

Only the recipient's account owner can respond. Responses are idempotent and scoped
to the recipient organization. Duplicate pending/accepted requests do not create new
notifications. Declined requests cannot be immediately re-sent; requests are bounded
to 20 per sender per day and 100 pending per recipient. Exact account ID lookup and
opt-in complete-email lookup retain their existing enumeration controls.

Receiving proofs are an internal transfer implementation detail. Saved contacts are
resolved by account identity and receive a fresh signed proof when listed, so a saved
friend does not stop working after the original proof expires. Inactive/unavailable
accounts are not offered as transfer contacts. Neither contact creation nor acceptance
moves funds. All sends retain the existing signed review, balance checks, approvals,
idempotency and Base Sepolia test-USDC restriction.
