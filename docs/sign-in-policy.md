# Sign-in requirements

At the user's request, ABI sign-in uses a verified email/password or a verified Google/GitHub identity without an additional ABI authenticator or recovery-code prompt. This applies to buyer login, legacy seller login and social identity completion. New and historical frontend deployments use the same server policy; refreshing an older login page clears a previously displayed factor prompt.

Password verification, disabled-account checks, email verification, provider session validation, identity bindings, CSRF protection, HttpOnly sessions and rate limits remain. On first Google/GitHub sign-in, a server-verified Supabase OAuth session with a confirmed email may bind to an existing ABI account only when its email is already verified and the account is active. The original user, memberships, wallets and balances are reused. Client-provided emails and editable provider metadata never establish identity. Non-OAuth linking still requires the existing ABI session, an explicit action and CSRF proof; a different previously bound Supabase subject is never overwritten. Social sign-in does not fabricate a higher provider assurance level.

Existing authenticator enrollment and recovery-code records are retained. Sign-in does not consume them. Explicit sensitive actions, including high-value approval step-up and seller payout changes, retain their existing checks. No account, secret or financial record is deleted by this release.

Existing social users complete sign-in automatically; only new users see the account-creation terms step.

Tests cover same-email OAuth reuse of a funded workspace, rejection of unverified/disabled/conflicting identities, non-OAuth linking proof, buyer and seller password login with an enrolled factor, rejection of wrong passwords, verified social sign-in, preservation of factor state and the existing sensitive-action checks. UI checks verify that sign-in forms submit without factor fields or an authenticator prompt.
