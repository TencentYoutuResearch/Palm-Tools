# Windows 安装包与应用内自动更新（Electron）

远端 Release 的 Windows 侧从「只有便携 ZIP」扩展为「NSIS 安装包 + 便携 ZIP +
独立更新 feed」。实现方式选 **electron-builder NSIS + electron-updater generic
provider**，理由：

- electron-builder 的 `--prepackaged` 直接复用 `apps/shell-electron/package.mjs`
  已经 staged 的 `target/electron-app/Kode-win32-x64` 目录，不重打 Electron、
  asar、Rust/Bun sidecar 与 DSH 资源；macOS 的 `deploy/package-electron-macos.sh`
  / DMG / Squirrel.Mac feed 完全不变，不产生双轨打包维护。
- NSIS 提供可双击的安装向导、开始菜单/桌面快捷方式、控制面板卸载项，默认
  per-user 安装到 `%LOCALAPPDATA%\Programs\Kode`（免 UAC）。卸载只删除安装目录，
  不动 Electron userData、`~/.config/kode`、`~/.kode-memory` 等用户数据。
- electron-updater 与 Electron 内置 `autoUpdater` 的事件模型兼容
  （`update-available` / `update-downloaded` / `error` / `quitAndInstall`），
  并支持 sha512 校验与 blockmap 差量下载；Squirrel.Windows 方案还需要
  `--squirrel-*` 启动事件处理与 `%LOCALAPPDATA%` 强制布局，改动面更大。

## 产物

`publish-release` 上传 `release-assets/windows/*`（由 `windows-app` job 产出）：

| 产物 | 用途 |
| --- | --- |
| `kode_<version>_x64-setup.exe` | 可双击的 per-user NSIS 安装包 |
| `kode_<version>_x64-setup.exe.blockmap` | electron-updater 差量下载用 |
| `electron-win-x64.yml` | 专用更新 feed（`channel: electron-win-x64`） |
| `kode_<version>_x64-windows.zip` | 原有便携 ZIP，继续保留 |
| `kode_<version>_x64-windows-unsigned.txt` | 仅无证书时出现，说明 SmartScreen 降级 |

**绝不产 Tauri `latest.json`**：`updates.mjs` 的 GitHub Release 选择逻辑仍用
`selectRelease` 挑选通道/架构资产，但 Windows 的 native feed 是
`electron-win-x64.yml`，避免旧 Tauri 客户端跨壳误拉不兼容 Electron 包；
`deploy/verify-electron-windows-assets.mjs` 会把目录中出现 `latest.json` 视为错误。

## feed 与更新链路

`electron-builder.yml` 中 `publish.provider: generic`、`channel: electron-win-x64`，
生成形如（js-yaml 格式，字段由 `createUpdateInfo` 写入）：

```yaml
version: 0.2.24
files:
  - url: kode_0.2.24_x64-setup.exe
    sha512: <base64>
    size: 123456
path: kode_0.2.24_x64-setup.exe
sha512: <base64>
releaseDate: '...'
```

`updates.mjs` 找到更高版本的 Release 且同时存在版本化安装包与 feed 后，调用
`autoUpdater.setFeedURL({ provider: 'generic', channel: 'electron-win-x64',
url: 'https://github.com/TencentYoutuResearch/Palm-Tools/releases/download/v<version>' })`。
generic provider 把 `electron-win-x64.yml` 和 `files[].url` 拼到这个 tag 目录下，
因此每个 Release 自带版本匹配的 feed；`publish-release` 独立发布该 feed，版本号
由 `stamp-desktop-version.mjs` 统一写入，并由 verifier 校验 `version`/`path`/
`sha512`/`releaseDate` 与安装包实际 sha512 一致。

事件链路：`setFeedURL` → `checkForUpdates()`（自动下载）→ `update-available`
（校验 feed 版本与选中版本一致）→ `update-downloaded`（标记 ready，UI 显示
「更新已就绪」）→ 用户点重启 → `app.relaunch` 走 `updater.install()` →
`quitAndInstall()` 静默运行 `/S --updated` 安装并重启。`error` /
`update-not-available` / `checkForUpdates()` 返回的 promise rejection 都转成可重试错误。

只有 NSIS 安装的副本带 `resources/nsis-updates` marker（`main.mjs` 据此启用
native updater）；便携 ZIP 没有该 marker，保留 `shell.openExternal` 手动下载。
旧版 Release 只有 ZIP 时也走手动下载，缺任何 Windows 包则显示「更新包不可用」
（`pendingVersion`），不会静默假装成功。

## 签名与无证书降级

约定 Secret（当前仓库未配置，配了即自动生效）：

- `WINDOWS_CERTIFICATE_P12_BASE64`：含私钥的 `.p12/.pfx` Base64
- `WINDOWS_CERTIFICATE_PASSWORD`：证书密码（无密码可不配）

`run-windows.ps1 -Command electron-package -ElectronAssetsDir ...` 的顺序：

1. `build.ps1 -Package` 调 `package.mjs` 出完整打包目录（macOS 链不受影响）。
2. 有证书时解码到临时 pfx，用 `signtool sign /fd SHA256 /td SHA256
   /tr http://timestamp.digicert.com` 签 `Kode.exe` 与
   `resources/bin/{kode,kode-memory,kode-memory-mcp,specops}.exe`，逐个
   `signtool verify /pa`；并设置 `CSC_LINK`/`CSC_KEY_PASSWORD`。
   `electron-builder.yml` 固定 `signingHashAlgorithms: [sha256]` 与
   `rfc3161TimeStampServer`，由 electron-builder 在生成 feed 之前签安装包。
3. 压缩便携 ZIP（因此有证书时 ZIP 里的 exe 也是签过名的）。
4. `deploy/build-electron-windows-installer.mjs` 写入 `nsis-updates` marker，
   以 `--prepackaged --win --x64 --publish never` 运行 electron-builder，
   收集 setup.exe / blockmap / `electron-win-x64.yml`，最后删除 marker。
5. `deploy/verify-electron-windows-assets.mjs` 校验 x64 PE、blockmap、便携 ZIP、
   feed 字段和安装包 sha512，并与 `KODE_RELEASE_TAG` 对齐；有证书再
   `signtool verify` 安装包。

无证书时跳过 2/签名步骤，改为 CI `::warning::` + Release 目录里的
`kode_<version>_x64-windows-unsigned.txt`，明确说明 SmartScreen/Defender 可能
误报、只适合内部/开发者手动放行；流程不失败、不静默，feed 的 sha512 完整性
校验仍生效，但不校验发布者身份（未写 `app-update.yml` 的 `publisherName`）。
需要强制发布者校验时，应在有证书的构建里额外写入 `resources/app-update.yml`。

## 验证

- `cd kode/apps/shell-electron && npm test`：`updates.mjs` Windows 分支、feed
  版本不匹配/错误降级、macOS 回归，以及产物/feed 校验脚本的 fixture 测试。
- CI `electron-desktop-windows-latest` job 用 dev profile 出一次完整安装包，
  跑 verifier 并检查无签名降级 note；随后仍执行原有 packaged smoke。
- Release `windows-app` job 的 `Verify Windows installer and electron-win-x64 feed`
  步骤用 `KODE_RELEASE_TAG` 复核版本。
- 真机双击安装、UAC、开始菜单/卸载、以及应用内下载→安装→重启链路只能在
  Windows runner/真机上验证；本机（macOS）未做真机安装验证。

相关文件：`apps/shell-electron/{package.json,electron-builder.yml,updates.mjs,main.mjs}`、
`deploy/{build-electron-windows-installer.mjs,verify-electron-windows-assets.mjs}`、
`run-windows.ps1`、`.github/workflows/{release,ci}.yml`、
`packages/kode-i18n/locales/{zh-CN,en}.json`。
