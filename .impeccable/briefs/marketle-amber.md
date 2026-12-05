# Marketle amber & white surface brief

## Approved intent

The user selected the middle Amber & white study and requested liquid glass on both the landing page and app. Apply that material and palette to the existing interface. Preserve the landing composition, workspace structure, navigation destinations, receipt, Inter typography, responsive layout and established interaction behavior. This is a visual refinement; it does not authorize new product flows or a speculative redesign.

## Palette authority

The current source authority is `apps/web/src/app/marketle-amber.css`, imported last in the root layout, together with the dated Marketle section in `DESIGN.md` and `.impeccable/design.json` → `extensions.marketleAmberWhite`.

| Role | Value | Use |
| --- | --- | --- |
| Canvas | `#fdfdfc` | Clear warm white ground |
| Ink | `#292722` | Main text and labels on amber |
| Muted | `#615e56` | Secondary copy |
| Accent | `#e7aa23` | Primary actions |
| Accent hover | `#d69913` | Primary action hover |
| Link/focus | `#805500` | Readable links, caret and focus |
| Selected surface | `#fff3ce` | Selected navigation and controls |

Amber actions use charcoal labels. The shared Button reads `--color-on-accent` with a white fallback for other themes and exposes `data-variant` for the theme override. Semantic legacy brand blues reference the current tokens. Do not introduce purple or lavender interface accents. Preserve original third-party logos, semantic success/error colors and workspace card artwork.

## Glass scopes

Navigation and dock use white at approximately 70–72% with blur on the optical surface itself. Never place a backdrop filter on the shell ancestor of the fixed dock: it changes the dock's containing block. Selected landing and app panels use white at 68%, and fields use white at 82%, with restrained highlights and shadows. Keep the receipt white paper and text legible. Preserve solid fallback and reduced-transparency behavior.

Financial dialogs remain opaque white, including dialogs portaled outside the console subtree. Their backdrop, rim and shadow provide depth without allowing content behind the dialog to compete with transaction text. The workspace picker uses a denser white glass surface. The assistant orb uses amber and white rather than the old blue material. Preserve existing reduced-motion and keyboard behavior.

## Original logo pending

Use the user's original Marketle artwork only. The exact PNG is not accessible in this Cloud workspace; the supplied source path belongs to the user's computer. Keep the existing production logo until that file is available for an exact crop. Do not reconstruct, trace, recolor or substitute a concept-board logo. This brief does not claim the requested original logo has shipped.

## Preserved behavior

Keep existing forms, account/workspace selection, financial review and confirmation steps, loading/error/empty states, permissions and server enforcement. No backend changes are part of this visual work. Generated studies and browser fixtures do not establish live payments, SMS delivery, purchases, funding, settlement or production deployment.

## Evidence and limits

Documentation inspection on 5 December 2026 covered `DESIGN.md`, `.impeccable/design.json`, the final theme stylesheet, the root layout import, shared Button source, `/workspace/artifacts/marketle-amber/report.json`, the capture file list and refreshed `deposit-1440.png`, plus `/tmp/marketle-amber-fixed-build.log` and `/tmp/marketle-amber-fixed-browser.log`.

The refreshed report records amber backgrounds with charcoal labels, navigation blur, no horizontal overflow and no reported browser errors at 1440, 652, 390 and 320px. Sixteen refreshed captures cover landing, overview, deposit and settings at those widths. The report was written at 12:39:00 +0100, after the fixed build log at 12:38:22 +0100; the representative deposit capture was written at 12:38:45 +0100. These confirmation fixture checks are verified. The representative capture visibly shows the dock at the bottom, a warm amber/white orb and an opaque readable financial dialog. The implementation record also confirms explicit dock-bound and settled-dialog opacity checks (opacity 1, white background); those details are not fields in the saved report.

The source contains all three reviewer corrections: no filter on the fixed dock's shell ancestor, amber/white orb and opaque portaled financial dialogs. Confirmation capture waits for dialog opacity to settle. The implementation record reports the fixed build completed successfully, and its inspected log ends with the generated route summary. The initial 186 tests, web build and typecheck were reported passing; this documentation pass did not rerun them. Final reviewer verdict and production deployment remain pending at the time of writing. Fixture screenshots and computed-style checks establish bounded presentation evidence, not live financial or SMS operation.

Older blue/white prose and literal blue component previews remain in the accumulated design documents. They describe earlier revisions and conflict with the newer dated Marketle authority. Follow the dated Marketle section and final imported theme for this surface; do not infer a fresh visual verdict or deployment from earlier liquid-wallet evidence. The primary-button frontmatter now references the ink token for its label, matching the approved charcoal-on-amber treatment.

Subsequent verdict: the finish reviewer marked all three findings resolved and returned **ship for the reviewed theme scope**, based on refreshed desktop/mobile settings and deposit captures. This verdict covers dock placement, the amber/white orb and opaque financial dialogs. Original logo integration remains separately pending the exact file.
