# Design

## Root cause

The Windows IME gate buffers PTY output during a composition and replays it on
`compositionend`. Two defects amplify latency:

1. The replay was wrapped in `requestAnimationFrame`, adding a frame delay.
2. Nothing cleared the gate on focus loss. A missed `compositionend` left it
   buffering indefinitely, which matches the intermittent "sometimes very
   laggy" symptom.

## Change

In `Terminal.svelte`, replace the composition handlers with:

```text
flushImeOutput = end gate + write pending bytes synchronously
compositionstart -> begin gate
compositionend   -> flushImeOutput
textarea blur    -> flushImeOutput
window blur      -> flushImeOutput
```

`TerminalImeOutputGate` itself is unchanged. Its `end()` is idempotent, so the
extra blur flushes are safe when composition already ended.

## Verification

- Keep the existing IME gate unit tests green.
- Run `svelte-check` and the full GUI check.
- Launch a dev instance and confirm a TCodex session still renders and accepts
  input; Chinese IME behavior is validated interactively by the user's IME.
