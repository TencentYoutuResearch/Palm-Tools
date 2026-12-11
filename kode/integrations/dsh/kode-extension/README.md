# kode.new-ui — dsh view for Kode desktop

Kode extension (`kode-extension.json`, schema `kode.extension/v1`) that shows
Kode sessions in the DeepSeek Harness conversation UI and switches them
between Kode's terminal and dsh.

It wraps the `@kode/dsh` integration in this directory's parent; nothing is
forked. `npm run build:kode-extension` (from `integrations/dsh`) packs that
integration into `vendor/kode-dsh.tgz` and writes the finished extension to
`dist/kode-extension/`. `./run.sh app` does this and bundles the result into
the app, which installs it on first start.

At runtime `bin/start.mjs` reuses the authenticated view of a running Desktop
Host on the same Kode workbench. If no DSH runtime owns the workbench, it can
install and start the pinned CLI with the `kode` profile in `DSH_HOME` (default:
`~/.dsh`). The installer cache stays in the extension's data directory.

For a switch from a release that used the old private `dsh-home`, quit both
apps and confirm that no DSH Host or agent is writing either store. Leave the
shared Kode session server running. Use Node 24.22.3 and the node_modules of
the released DSH runtime to preview the import:

```sh
node scripts/migrate-dsh-sessions.js --source "$PRIVATE_DSH_HOME" \
  --target "${DSH_HOME:-$HOME/.dsh}" --runtime-modules "$DSH_NODE_MODULES"
```

Run it again with `--apply --offline --backup-dir "$BACKUP_DIRECTORY"` only
after reviewing the preview. The script backs up both session trees, validates
with the DSH reader, and never replaces a target log or removes the source.
Different histories that use the same ID are copied under new IDs; the report
maps the copies, which do not inherit the conflicting ID's live Agent binding.
Profile settings, credentials, and generated indexes are not imported.

Start Desktop first, wait for it to own the runtime and advertise its view,
then open the DSH view in Kode. If Kode starts a CLI Host first, close that view
before switching ownership back to Desktop.
