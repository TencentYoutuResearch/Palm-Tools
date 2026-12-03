---
schema_version: 2
id: fix-windows-ime-input-lag
document_class: tasks
status: proposed
---

# Tasks

- [x] Flush deferred IME output synchronously on composition end.
- [x] Reset the IME gate on textarea and window blur.
- [x] Run focused tests and svelte-check.
- [ ] Validate Chinese IME typing on a Windows dev instance.
