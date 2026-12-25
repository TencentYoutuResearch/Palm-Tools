<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../../docs/images/kode-brand-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="../../docs/images/kode-brand-light.svg" />
    <img src="../../docs/images/kode-brand-dark.svg" alt="KODE. HARNESS" width="380" />
  </picture>
</p>

# kode mobile

iOS / Android 伴侣 App,实时观察并轻量操作桌面 GUI 上跑的 codebuddy / claude session。

## 架构对位

```
桌面 GUI(Tauri+Svelte) ── outbound WSS ──► kode-sync-server
                                              ▲
kode-mobile(Flutter)    ─── HTTPS + WSS ──────┘
一次性 QR secret        ─── claim token ─────► flutter_secure_storage
```

按 [PROTOCOL.md v1](../../.specops/specs/remote-protocol.md) 协议通信。

## 快速开始

```bash
# 1. 装依赖
cd apps/mobile && flutter pub get

# 2. 跑测试(协议解析层 9 个测试)
flutter test

# 3. 跑模拟器(需要 Android Studio / Xcode)
flutter run

# 4. 静态分析
flutter analyze
```

Android 模拟器无法直接访问本机 Kode bridge 或受到 IOA/WOA 拦截时，使用
[adb reverse 隧道配对](../../docs/arch/mobile-emulator-tunnel.md) 直连本机
`kode --kode-workbench-server`。

## iOS ad-hoc 导出

```bash
# 在 kode 目录下执行。先出不签名的归档，再用仓库里的导出配置重签。
cd apps/mobile && flutter build ipa --no-codesign && cd ../..
xcodebuild -exportArchive -archivePath apps/mobile/build/ios/archive/Runner.xcarchive \
  -exportOptionsPlist apps/mobile/ios/ExportOptions-adhoc.plist \
  -exportPath apps/mobile/build/ios/export
node deploy/verify-ios-ipa.mjs apps/mobile/build/ios/export/kode_mobile.ipa \
  --export-options apps/mobile/ios/ExportOptions-adhoc.plist \
  --packaging-log apps/mobile/build/ios/export/Packaging.log
```

导出后必须跑最后一步。手表应用或扩展没有描述文件时，`xcodebuild -exportArchive` 仍然报 `EXPORT SUCCEEDED`，只是导出的包里该目标没有签名权限，安装到手表面前才被拒绝。归档是带 `--no-codesign` 构建的，签名权限要到导出时才写入，所以只能检查导出的结果。

`ExportOptions-adhoc.plist` 的 `provisioningProfiles` 必须覆盖工程里每一个会进 IPA 的目标。新增手表应用或扩展时同步添加映射，PR 检查会用不依赖 Xcode 的静态模式核对：

```bash
node deploy/verify-ios-ipa.mjs --export-options apps/mobile/ios/ExportOptions-adhoc.plist \
  --project apps/mobile/ios/Runner.xcodeproj/project.pbxproj
```

## 版本名与构建号

安装包的版本名是它所属发布的版本。Kode 的一次发布是一个 `vX.Y.Z` tag，桌面端的 Release workflow 用 `deploy/stamp-desktop-version.mjs` 把 tag 写进各个桌面安装包；手机包取同一个名字：`tool/version_name.sh` 给出打包所基于的提交所包含的最新一个发布 tag（去掉 `v`），所以 tag 打出之后的构建仍属于这次发布，直到下一个 tag。提交里没有任何发布 tag 时脚本报错、构建停止，不会给包编一个版本名。

Android 的 `versionName` 与 iOS 的 `CFBundleShortVersionString`（主应用与手表应用一致）都来自这个脚本，`flutter build` 的 `--build-name` 改不了它们：两个值都在它之后写进包里。`pubspec.yaml` 的 `version: 0.0.0+0` 只是 Flutter 构建时要求这一行存在，版本名与构建号都不从它取；包里如果出现 `0.0.0`，说明这次构建没有走到写入版本的那一步。`test/package_version_test.dart` 会执行脚本与 Xcode 的写入阶段，版本名或构建号改从别处读取时测试失败。

每次出包还带一个只属于这次构建的构建号。Android 的 `versionCode` 与 iOS 的 `CFBundleVersion`（主应用与手表应用一致）取打包那一刻的 Unix 时间（秒），由 `tool/build_number.sh` 给出，连续两次出包的构建号必然不同。

查看包内的版本名与构建号：

```bash
# Android：versionName 与 versionCode
"$ANDROID_HOME"/build-tools/*/aapt dump badging build/app/outputs/flutter-apk/app-release.apk | grep -o "versionName='[^']*'"
"$ANDROID_HOME"/build-tools/*/aapt dump badging build/app/outputs/flutter-apk/app-release.apk | grep -o "versionCode='[^']*'"
# iOS 归档：CFBundleShortVersionString 与 CFBundleVersion
plutil -extract CFBundleShortVersionString raw build/ios/archive/Runner.xcarchive/Products/Applications/Runner.app/Info.plist
plutil -extract CFBundleVersion raw build/ios/archive/Runner.xcarchive/Products/Applications/Runner.app/Info.plist
```

两个平台各自在打包时取号，同一次发布的 iOS 包与 Android 包会相差两次打包之间的秒数。需要两个包的构建号一致时，出包前固定一次：

```bash
export KODE_MOBILE_BUILD_NUMBER="$(sh tool/build_number.sh)"
flutter build ipa --release --no-codesign --dart-define-from-file=relay.env
flutter build apk --release
```

手机上的 **Devices → Preferences** 末尾会显示已安装包的版本、构建号，以及构建号所对应的构建时间；没有原生通道的平台（如 macOS 运行）不显示这一项。

## Apple Watch

手表应用是 `ios/KodeWatch/` 下的独立 target(`KodeWatch`),随 iOS App 一起进 IPA。手机只通过 WatchConnectivity 把服务器绑定和登录态下发给手表(`lib/src/platform/watch_link.dart` → `Runner/WatchBridge.swift`);会话、伙伴名册和伙伴任务板由手表直接请求桌面或中继的 REST 接口,和手机读的是同一份数据。

- 会话按工作目录分组;属于某个伙伴的会话归入 `Partners` 区块,按等待处理、运行中、空闲排序。
- 有伙伴任务等待处理时,列表顶部出现入口,可在手表上同意或拒绝计划。对外发送的消息草稿只能在桌面端发送,手表上只能拒绝。
- 桌面版本较旧、没有伙伴接口时,手表只显示会话,不报错。

手表逻辑的单元测试在 `ios/KodeWatchTests/`,CI 不跑,改动后本地执行。工程引用了 Flutter 生成的 Swift 包,新的检出要先 `flutter pub get`:

```bash
xcodebuild test -project apps/mobile/ios/Runner.xcodeproj -scheme KodeWatch \
  -destination 'platform=watchOS Simulator,name=Apple Watch Series 11 (42mm)'
```

## 手机创建 session

在 session 列表右上角点 **+ / New session**，选择桌面已启用的 backend、模型和工作目录。
模型可用 backend 默认值、动态模型列表或自定义 ID（backend 支持时）；目录支持手输绝对路径、最近目录和远端目录浏览。
创建成功直接进入新会话，权限沿用桌面默认行为。路径始终属于所选桌面，不是手机本地路径。

此功能需要同时更新 Flutter App、桌面 GUI 和 `kode-sync-server`。
桌面必须在线；创建超时会保留请求并显示 **Check creation result**，重复查询不会再次创建。

## 切换监控 Worker

同一个 sync server 可以连接多台 Worker。点击 session 列表顶部的
`kode · <Worker>` 打开 Worker 列表；在线 Worker 可以直接切换，选择会持久化，
冷启动后仍监控上次选择的 Worker。会话列表、创建 session 的桌面目录/backend
目录、消息命令和 WebSocket 事件都会跟随当前 Worker。

配对 token 仍归属于最初扫码的 Worker；跨 Worker 切换由服务端
`workers.monitor` scope 授权。旧版服务端或旧绑定没有该 scope 时保持原有的
单 Worker 行为。

## 配对流程

1. 桌面 kode GUI:`Cmd+P` → "Show Pairing QR…"
2. 手机 App 启动 → 自动跳到 `/pair` 屏 → 点 "Open camera" → 扫 QR
3. App 向中心服务兑换一次性 secret,获得 scoped mobile token
   - 走 `GET /api/v1/healthz` + `GET /api/v1/sessions` 双重验证
4. 跳转到 session 列表 → 实时反映桌面 spawn / kill / model 切换

公网入口若由 DevCloud `AIO-Forward` 托管，客户端会先通过 `/healthz`
完成访问 Cookie 握手，并在后续 REST 与 WebSocket 请求中复用该内存 Cookie。
Kode 的配对 secret 和 mobile bearer token 仍分别负责一次性绑定和 API 授权；
AIO Cookie 不会写入 endpoint storage，也不会编码进二维码。

## 已完成(9.2.0-9.2.1)

- 项目脚手架(riverpod + go_router + dio + web_socket_channel + sqflite + secure_storage + flutter_zxing)

> Scanner: `flutter_zxing` (MIT) — ZXing C++ core Apache 2.0, iOS 无专有传递依赖。
> 此前 `mobile_scanner` 在 iOS 拉 `GoogleMLKit/BarcodeScanning`(Google "Copyright" license,非 OSI)。
- 协议层 Dart 数据模型(Envelope / SessionDto / Endpoint URI 解析)
- ApiClient(REST 全套 + JWT login)
- WSClient(自动重连 + 指数退避 + 25s ping)
- EndpointStorage(钥匙串 / Android Keystore)
- 配对屏:扫码 / 手输 / 健康检查 / 自动持久化
- Sessions 列表屏:状态徽章 + backend chip + model chip + token 计数 + WS 实时更新
- Session debug sheet(临时占位,9.2.3 替换为完整对话视图)

## 待做(独立仓接手)

- [ ] **9.2.3 详情屏** — 消息流(对话气泡)+ tool_use 折叠卡 + AskUserQuestion 原生 picker + Plan markdown viewer
- [ ] **9.2.4 输入框** — 文本 → POST `/input`;长按快捷指令
- [ ] **9.2.5 离线缓存** — sqflite 缓存 message / tool_use,WS 重连后走 `/history?from=` 增量
- [ ] **9.2.6 多 endpoint** — 桌面 + 远端共存,手势切换
- [ ] **CI** — `flutter analyze` + `flutter test` GitHub Action
- [x] **iOS/Android 配置** — `Info.plist` Camera 权限文案 ✓、Android `CAMERA` 权限 ✓(scanner 改用 flutter_zxing,避开 GoogleMLKit 闭源依赖)、Android `AndroidManifest.xml` 网络白名单(LAN HTTP 默认 NSAllowsArbitraryLoads)

## 模块结构

```
lib/
├── main.dart                 入口 + go_router 路由
└── src/
    ├── protocol/             Envelope / SessionDto / Endpoint URI 解析
    ├── api/                  REST(dio) + WS(web_socket_channel)+ 自动重连
    ├── storage/              FlutterSecureStorage 包装
    ├── state/                Riverpod providers 共享
    └── ui/
        ├── pair/             配对屏(scan / manual)
        └── sessions/         主屏 list + session debug sheet
```
