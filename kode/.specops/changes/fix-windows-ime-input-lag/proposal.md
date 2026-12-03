---
schema_version: 2
id: fix-windows-ime-input-lag
kind: bug
document_class: work_item
work_type: bug
title: Fix Windows Chinese IME input echo lag
status: proposed
verifies:
  - typescript
paths:
  - apps/gui/src/lib/Terminal.svelte
---

# Fix Windows Chinese IME input echo lag

## Motivation

On Windows, typing Chinese through an IME sometimes leaves the terminal input
echo lagging: after confirming a composition the text and cursor show up late,
which causes repeated input. English input is not noticeably affected.

`Terminal.svelte` wires `TerminalImeOutputGate` to defer PTY redraws while an
IME composition is open. The gate is only cleared on `compositionend` and the
flush was deferred by `requestAnimationFrame`. If `compositionend` never fires
(window blur, an IME dismissing its popup without committing), the gate stays
in the deferring state and keeps buffering output until the byte bound is hit.

## Scope

- Flush deferred IME output synchronously when composition ends.
- Reset the gate when the terminal textarea or the window loses focus.
- Preserve macOS and non-Windows behavior unchanged.

## Acceptance Criteria

- [ ] Chinese IME input no longer stalls the echo after a composition.
- [ ] Focus loss cannot strand the gate in the deferring state.
- [ ] Non-Windows path is unchanged.
- [ ] Focused tests and the full GUI check pass.

## Out of Scope

- Redesigning the IME deferral around ANSI cursor tracking.
- Changing English input or the terminal mouse path.

## Constitution Conflicts

None. The change stays inside the Windows terminal input/output boundary.
