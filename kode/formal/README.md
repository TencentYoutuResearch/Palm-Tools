# Kode 第 5 层 · 形式化验证

在仓库根目录运行。BFS 只使用 Node 内置模块。MBT 的隔离导入使用 Node 22.15+ 的模块钩子。

```sh
node kode/formal/checker/run-all.mjs --json
node --test kode/formal/checker/*.test.mjs
git diff --check
```

BFS 检查初始状态及每条可达边，包括到达已访问状态的边。状态数按状态去重，转移数计入自环和到达相同状态的不同动作。最大深度是各可达状态的最短距离中的最大值。每个失败性质保留第一条最短反例，入口在发现违规时返回非零状态。

| 模型 | 实现依据与有限模型范围 |
| --- | --- |
| SessionTree | [会话树投影](../crates/kode-bridge/src/messaging/session_tree.rs#L123)、[主会话优先](../crates/kode-bridge/src/messaging/ext/session_tools.rs#L646)、[角色上限门禁](../crates/kode-bridge/src/messaging/ext/session_tools.rs#L1489)、[角色配置校验](../crates/kode-bridge/src/messaging/delegation_roles.rs#L84)、[内存授权](../crates/kode-bridge/src/messaging/memory_routing.rs#L433)。抽象为一个主会话、最多三个子节点、深度上限二、每个父节点同角色活跃扇出一。完成的 Watch 节点保留历史且退出活跃计数。角色标识在本模型中按子会话类型分组。稳定节点按创建顺序编号，代表新建委派。 |
| RuntimeSwitch | [DSH → TUI 批次](../apps/gui/src/lib/runtime_switch.ts#L425)、[前台启动与后台冷挂载](../apps/gui/src/lib/runtime_switch_batch.ts#L21)、[快速空退](../apps/gui/src/lib/sessions.ts#L509)、[迁移失败闩锁](../apps/gui/src/lib/runtime_switch.ts#L665)、[Watch 空退出过滤](../crates/kode-bridge/src/messaging/ext/watches.rs#L352)。模型从三个历史会话出发，批次只启动前台，之后显式选择可激活后台会话。用 2999/3000 ms 和零/一轮覆盖分界。零轮会话抽象为无报告、无运行和无任务的空 GUI 会话。失败闩锁建模为本轮切换内阻止自动重启。 |
| RelayDelivery | [设备状态](../crates/kode-relay/src/tenant.rs#L30)、[重连接管](../crates/kode-relay/src/agent.rs#L86)、[旧连接检查](../crates/kode-relay/src/agent.rs#L181)、[SQLite 恢复与比较写入](../crates/kode-relay/src/persistence.rs#L49)、[跨伙伴默认排队回归测试](../crates/kode-bridge/src/messaging/tests.rs#L2611)。模型包含一个设备、两个请求和最多三个代际。请求状态 0/1/2 分别表示无记录、已接受待结算和已结算。接受请求的副作用和持久化回执抽象为一次提交。 |
| AtomicUpgrade | 本机只读参考 `/tmp/kode-cutover-partner-evolution-p15.py` 的状态文件原子替换（22 行）、兄弟会话等待（182 行）、切换与重入（315–355 行）及最终验证（390 行）。模型以 `old` 与 `target` 表示构建 SHA，将阶段持久化和对应副作用抽象为原子步骤。每个在途持久阶段允许唤醒后继续或回滚，这是目标恢复契约。本机参考脚本在 `stopping` 或 `swapped` 重入会报错，且保存 `restarted` 后才发起 launch。模型的绿色结果仅覆盖阶段边界，launch 前的崩溃窗口仍需由实现级测试覆盖。 |

四个反向变异分别模拟主会话误分类、批量拉起 PTY、旧代际覆盖和唤醒时二次重启。测试打印实际反例并比对最短动作序列。TLA+ 与 JavaScript 使用各自的有限表示，BFS 计数以 JavaScript 模型为准。

## MBT 与 CI

```sh
node kode/formal/checker/run-all.mjs --export-traces
git diff --exit-code -- kode/formal/traces
```

每个版本 1 夹具含 `normal`、`boundary`、`counterexample.trace`。步骤包含动作名与执行后的状态，首项 `Init` 对应初始状态。Rust 集成测试可用 `serde_json` 读取夹具，把动作映射到各自的测试入口并比较相关状态投影。反例用于验证实现拒绝对应坏转移。TLC 对 TLA+ 独立穷举，跨语言适配时将会话编号转换为 TLA+ 的一基序列，并将 Node 数组集合投影为 TLA+ 集合。

Node MBT 重放四份模型夹具，并导入生产 `auto-digest.js` 的 `sanitize()` 和 Host 调用的 `tool-result.js` 的 `cleanToolResult()`。测试用固定种子生成合成密钥注入，隔离会摘要和提案的依赖。JSON 回放验证嵌套字段和线上序列化行为。

基线 `kode/scripts/verify.mjs` 只接受 `lint/unit/integration/e2e` 层。CI 集成时在共享脚本注册 `formal` 层，并在明确指定 `--tier formal` 或自动检测到 `kode/formal/` 变化时调度以下两条命令。当前可在 CI 直接运行同样的命令。

```sh
node kode/formal/checker/run-all.mjs --json
node --test kode/formal/checker/*.test.mjs
```

## TLC

将 `TLA_JAR` 设为本机 `tla2tools.jar` 的绝对路径。从仓库根目录执行以下命令。临时目录保存 TLC 的运行产物。

```sh
cd kode/formal/tla
for model in SessionTree RuntimeSwitch RelayDelivery AtomicUpgrade; do
  java -cp "$TLA_JAR" tlc2.TLC -workers 1 -metadir "$(mktemp -d)" -config "$model.cfg" "$model.tla" || exit
done
```
