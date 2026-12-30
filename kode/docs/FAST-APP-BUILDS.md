# 本地增量构建 Kode.app

在 `kode/` 目录运行。两种模式都重新组装 Electron 应用，沿用原有签名流程和 macOS 包检查，包括 `codesign --verify --deep --strict`。构建不会安装或重启应用。

| 命令 | 用途 |
| --- | --- |
| `./run.sh app --fast` | 日常增量，默认使用 Cargo dev profile（关闭调试符号），仅生成 .app |
| `./run.sh app` | 全量执行各层构建，默认使用 release profile，生成 .app、DMG 和 ZIP |
| `./run.sh app --fast --with-linux` | 没有匹配的 Linux 包时允许 Docker 构建，也可去掉 `--fast` |

应用位于 `target/electron-app/Kode-darwin-{arm64,x64}/Kode.app`。快速模式保留旧 DMG/ZIP，升级时请使用本次验证通过的 .app，或运行全量命令重新生成安装包。先退出已安装应用，再通过 Finder 替换并打开。正在 Kode 中工作的会话会随退出而中断。

## Linux 远端部署资源

默认依次检查 `KODE_LINUX_BUNDLE` 指向的归档、`deploy/resources/`、Tauri 资源目录、上一次本地 Electron 产物和 `/Applications/Kode.app`。非标准安装位置可设置 `KODE_INSTALLED_APP`。每个候选包都通过 `node deploy/linux-bundle-source.mjs check` 校验，首个匹配包会暂存到 `deploy/resources/`。缺失或源码哈希不匹配时默认终止。

```bash
KODE_LINUX_BUNDLE=/absolute/path/kode-remote-memory-bridge-linux-musl.tar.gz ./run.sh app --fast
KODE_BUILD_LINUX_BUNDLES=1 ./run.sh app  # 同 --with-linux，仅在没有匹配包时编译
```

已有的 `KODE_USE_PREBUILT_LINUX_BUNDLES=1` 优先禁止编译。脚本不会自行开启过期包豁免。修改 Rust 共享源码后可能需要重新获取匹配的 musl 包。

## 缓存与排查

- 快速模式默认使用 `~/Library/Caches/kode/electron-cargo`，可用 `CARGO_TARGET_DIR` 覆盖。每次由 Cargo 判断 CLI、Bridge 和 Memory 的依赖变化。首次冷编译仍需要时间。需要优化二进制时使用 `KODE_ELECTRON_PACKAGE_PROFILE=release ./run.sh app --fast`。
- GUI、SpecOps、DSH 和 macOS 通知模块按源码、依赖清单、构建脚本及产物内容判断是否复用。看到 `Reusing gui` 等日志即命中。指纹保存在当前工作树的 `target/electron-layers/`。工具链变更后可删除该目录再运行快速构建。npm 依赖变化时请先在对应目录运行 `npm ci`。
- 本地构建可能重新生成受版本管理的 SpecOps 前端文件。提交前检查 `git status`，避免混入无关产物。
