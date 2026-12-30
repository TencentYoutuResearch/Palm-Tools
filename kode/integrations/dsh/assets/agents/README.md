Agent marks are copied unchanged from `apps/gui/public/backend-icons/` in this
repository: `codex.png`, `claudecode.png`, `codebuddy.png`, `cursor.png`,
`antigravity.png`, `gemini.png`, and `amp.png`. They retain the existing Kode
frontend's artwork and brand attribution. Cursor uses the same monochrome mask
treatment in the dsh frontend. Conversation avatars are loaded from the user's
Kode avatar library and are not bundled here.

`transparent/*.png` mirrors `apps/gui/public/backend-icons/transparent/*.png`
(`codex`, `codebuddy`, `kiro`, `kode`): de-boxed, transparent-background
full-color marks (256×256) used by the usage notch and Notch CLI settings
selector so boxed app tiles match the transparent brand marks without altering
the original full-tile assets above.

`mono/*.png` mirrors `apps/gui/public/backend-icons/mono/*.png` (`cursor`,
`droid`, `githubcopilot`, `grok`, `kimi`, `opencode`, `pi`): optically centered
white alpha masks (256×256) for the 7 native monochrome providers, rendered via
CSS `mask-image` with theme-adaptive ink across dark and light surfaces.

`kode-wordmark-ink.png` and `kode-wordmark-red.png` split `kode-logo.png` into
two transparent layers (1258×448, `[{K} Emblem] KODE.` lockup): the theme-adaptive
strokes become an alpha mask tinted with the theme's text ink, the crimson strokes
keep `#FA1A41`. The sidebar and blank-session hero stack them alongside the vector
outlined `HARNESS` capsule badge.
