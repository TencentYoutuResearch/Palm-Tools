/** Validate upstream window ownership before installing the shared native bridge. */
export const marker = '// Kode owned Desktop integration'
// Older Desktop shells authenticate the native welcome client a second time
// through Chromium's stale cookie jar. Reuse the owned Host cookie, as rc.3 does.
export function patchWelcomeAuthentication(main) {
  return main.replace("welcomeBackend = await connectDesktopWelcome(ready.url, (input, init) => net.fetch(input, init), async () => (await session.defaultSession.cookies.get({ url: ready.url })).map((cookie) => `${cookie.name}=${cookie.value}`).join(\"; \"));", "welcomeBackend = await connectDesktopWelcome(new URL(\"/\", ready.url).href, (input, init) => fetch(input, { ...init, headers: { ...init?.headers, cookie: hostCookie } }), async () => hostCookie);")
}
export const deadlineMarker = '// Kode Desktop Host deadline'
const deadlineImport = runtime => `${deadlineMarker}\nimport { desktopHostDeadline as kodeHostDeadline } from ${JSON.stringify(runtime)};\n`

function replaceOnce(source, anchor, replacement) {
  if (source.split(anchor).length !== 2) throw new Error('Desktop Host lifecycle contract changed')
  return source.replace(anchor, replacement)
}

export function patchDesktopHostShutdown(host, runtime) {
  if (host.includes(deadlineMarker)) return host
  const start = 'const stop = () => stopping ??= (async () => {\n\t\tfor (const abort of dragReads.values()) abort.abort();'
  const end = 'if (running !== void 0) process.exit();\n\t})();'
  host = replaceOnce(host, start, 'const stop = () => stopping ??= kodeHostDeadline((async () => {\n\t\tfor (const abort of dragReads.values()) abort.abort();')
  host = replaceOnce(host, end, `if (running !== void 0) process.exit();
\t})(), 8000, () => new Error("DSH Desktop Host shutdown timed out after 8 seconds")).catch((error) => {
\t\tconsole.error(error);
\t\tprocess.exit(1);
\t});`)
  return deadlineImport(runtime) + host
}

function patchDesktopHostStartup(main, runtime) {
  if (main.includes(deadlineMarker) || !main.includes('var DesktopHostProcess = class')) return main
  const anchor = '\n\t\treturn this.readyPromise;\n\t}'
  return deadlineImport(runtime) + replaceOnce(main, anchor, `
\t\tthis.readyPromise = kodeHostDeadline(this.readyPromise, 30000, () => {
\t\t\tconst stderr = this.stderr.trim();
\t\t\treturn new Error("DSH Desktop Host startup timed out after 30 seconds waiting for ready" + (stderr ? ": " + stderr : ""));
\t\t});
\t\treturn this.readyPromise;
\t}`)
}

export function patchDesktopSources(main, preload, bridgeSpecifier, runtimeSpecifier) {
  main = patchWelcomeAuthentication(main)
  if (runtimeSpecifier) main = patchDesktopHostStartup(main, runtimeSpecifier)
  if (!main.includes(marker)) {
    const anchor = 'window.webContents.setWindowOpenHandler(({ url }) => {'
    if (main.split(anchor).length !== 2) throw new Error('Desktop window-open contract changed')
    main = main.replace(anchor, `window.webContents.on("did-create-window", (child, details) => kodeDesktopShell.childCreated(window, child, details));
    window.webContents.setWindowOpenHandler((details) => {
      const native = kodeDesktopShell.windowOpen(window, details);
      if (native) return native;
      const { url } = details;`)
    main = main.replaceAll('app.relaunch();', 'app.relaunch(process.env.KODE_DESKTOP_EXECUTABLE ? { execPath: process.env.KODE_DESKTOP_EXECUTABLE } : undefined);')
    main = `${marker}
  import * as kodeElectron from 'electron';
  import { installDesktopShell } from ${JSON.stringify(bridgeSpecifier)};
  const kodeDesktopShell = installDesktopShell(kodeElectron);
  ` + main
  }
  if (!preload.includes(marker)) {
    if (!preload.includes('contextBridge.exposeInMainWorld') || !preload.includes('ipcRenderer')) throw new Error('Desktop preload contract changed')
    preload += `
  ${marker}
  {
    const { contextBridge, ipcRenderer } = require('electron');
    contextBridge.exposeInMainWorld('kodeDesktop', {
      island: process.platform === 'darwin',
      resizeIsland: size => ipcRenderer.send('kode-desktop:island-size', size),
      notify: data => ipcRenderer.invoke('kode-desktop:notification', data),
      openNotificationSettings: () => ipcRenderer.invoke('kode-desktop:notification-settings'),
      onNotificationClick: callback => {
        const handler = (_event, key) => callback(key);
        ipcRenderer.on('kode-desktop:notification-click', handler);
        return () => ipcRenderer.removeListener('kode-desktop:notification-click', handler);
      },
    });
  }
  `
  }
  if (!preload.includes('kode-desktop:dictate')) preload = preload.replace(
    "contextBridge.exposeInMainWorld('kodeDesktop', {",
    "contextBridge.exposeInMainWorld('kodeDesktop', {\n      dictate: process.platform === 'darwin' ? () => ipcRenderer.invoke('kode-desktop:dictate') : undefined,")
  return { main, preload }
}
