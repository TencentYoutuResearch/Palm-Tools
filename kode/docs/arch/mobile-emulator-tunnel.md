# Android 模拟器经 adb reverse 直连本机 Kode

用于本机调试移动端 App 时，绕过 IOA/WOA 对 `*.devcloud.woa.com` 等内网域名的拦截，
让模拟器直接连接本机运行中的 Kode workbench bridge。链路只在 `127.0.0.1` 内转发，
不依赖外网入口，也不需要重启 live Kode。

## 链路

```text
Android App
  -> http://127.0.0.1:18787
  -> adb reverse
  -> 本机 127.0.0.1:59653 (kode --kode-workbench-server)
  -> desktop-engine / 本机会话与伙伴任务
```

`kode pair --direct` 会优先发现 `workbench-connection.json` 中的 workbench bridge，
因此本机实际端口可能是 `59653`，而不是 `kode desktop-engine` 的 `47870`。配对码只存在
签发它的进程内，隧道必须指向同一个端口，否则 claim 会返回 `401 unauthorized`。

## 完整步骤

1. 启动 Android 模拟器，确认设备在线：

   ```bash
   adb devices -l
   ```

2. 确认真实 workbench bridge 端口：

   ```bash
   jq -r .url "$HOME/Library/Application Support/kode/workbench-connection.json"
   lsof -nP -iTCP:59653 -sTCP:LISTEN
   curl --noproxy '*' -sS http://127.0.0.1:59653/api/v1/healthz
   ```

3. 建立模拟器到本机 bridge 的端口转发：

   ```bash
   adb -s emulator-5554 reverse tcp:18787 tcp:59653
   adb -s emulator-5554 reverse --list
   ```

4. 用隧道地址生成一次性直连配对码：

   ```bash
   umask 077
   /Applications/Kode.app/Contents/Resources/bin/kode \
     pair --direct http://127.0.0.1:18787 > /tmp/kode-direct-pair.txt
   ```

   第一行是 `kode://pair?server=...&pairing_id=...&secret=...`，后面是终端 QR。
   配对码默认 5 分钟过期且只能使用一次。

5. 在模拟器的 Pair with kode 页面填写：

   - Server URL: `http://127.0.0.1:18787`
   - Pairing ID: URI 中的 `pairing_id`
   - One-time secret: URI 中的 `secret`

   点击 `Pair device`。成功后 App 会保存 `http://127.0.0.1:18787` 作为 endpoint，
   后续 REST 和 WebSocket 都经同一条 adb reverse 隧道。

6. 校验：

   ```bash
   adb -s emulator-5554 shell uiautomator dump /sdcard/window.xml
   adb -s emulator-5554 exec-out screencap -p > /tmp/kode-mobile.png
   ```

   页面进入会话列表并能看到本机会话 / 伙伴即配对成功。

## 常见问题

- **`401 unauthorized` / one-time secret invalid**：配对码和隧道端口不是同一个 bridge。
  确认 `kode pair --direct` 使用的是 `workbench-connection.json` 的端口，而不是 `47870`。
  可先在主机侧对同一端口做一次 claim 试探；试探成功会消耗配对码，随后重新生成即可。
- **模拟器重启或 adb 重连后失效**：`adb reverse` 不会跨设备重启保留，重新执行第 3 步。
- **IOA/WOA 拦截**：不要从模拟器访问 WOA 域名；使用 `127.0.0.1:18787` 的本地隧道即可。
  主机侧诊断 HTTP 时使用 `curl --noproxy '*'`，避免代理误接管 loopback。
- **不要使用旧的 QR 或日志中的 secret**：配对码是一次性的，调试结束后删除
  `/tmp/kode-direct-pair.txt`，并可用 `adb reverse --remove tcp:18787` 清理映射。

## 远端 sync-server 备选

如果确实要连远端 `kode-sync-server`，可以先建 SSH 本地转发（端口按实际配置调整）：

```bash
ssh -N -L 18787:127.0.0.1:8787 -p 36000 <user>@<devcloud-host>
adb -s emulator-5554 reverse tcp:18787 tcp:18787
```

注意 cloud pairing 的 claim 响应会返回服务端配置的 `public_url`，移动端可能随后切换回
公网/内网域名。在 IOA/WOA 场景下，优先使用上面的本机 workbench bridge 直连配对。
