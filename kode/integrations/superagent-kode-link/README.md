# kode-link：dsh-superagent 的 Kode 伙伴来源

这份补丁给 dsh-superagent 新增一个 Source（来源）插件：`dsh-superagent-kode`。它和飞书、GitHub、CNB 来源同级，
按 dsh-superagent 自己的 [008 Cookbook · Add a Source](https://cnb.woa.com/prow/dsh-workbench/-/blob/superagent/workbench-alpha3/docs/008-cookbook.md)
实现，没有改动 Engine、Policy、执行器或任何已有来源。

- 补丁：[`0001-kode-source.patch`](0001-kode-source.patch)
- 基线：`prow/dsh-workbench` 分支 `superagent/workbench-alpha3`，提交 `11156c1d8660c667cd8005917a368e1d1d44cb0d`
- 协议与身份参考：补丁内的 `src/sources/kode/README.md`

## 解决什么问题

dsh-superagent 的交付终点是“MR 待合并”。部署、联调、需要某人本机或内网环境才能做的调试，它从服务器上做不了。
Kode 伙伴是跑在每个人自己电脑上的智能体。接入后：

1. 执行器（worker）用 `kode-link` 命令列出已配对的伙伴，把这类工作交给某个人的伙伴；
2. 伙伴在本机完成后，把 `accepted / progress / need_info / done / failed` 回到同一个会话；
3. 执行器订阅该会话线程后，这些回复作为 Input 进入原工单，由执行器汇总，结论照常回到 CNB / 企微 / 飞书。

一个工单可以同时交给多个人的伙伴，各走各的会话。

## 身份怎么分清

- **每个伙伴单独配对**：伙伴本地生成随机密钥，只把 SHA-256 发来；管理员核对伙伴端显示的 12 位**指纹**一致后，
  在来源设置里填入“连接 ID + 指纹”才算批准。之后每个请求都用这把密钥认证。
- **发送者由密钥决定**，正文里写的名字不算数；已批准连接的密钥不能被重新配对替换（返回 409）。
- 每个伙伴只能读自己的收件箱、只能写自己的会话（线程键含连接 ID：`kode:<所属人>/<伙伴>:<会话>`）。
- **伙伴写的话是机器人的话**（`human: false`）：在策略的伙伴名单里最多成为“推断”候选，不能发起明确请求、不能停工单。
  这沿用 dsh-superagent 原有的授权模型（002 Authorization），kode-link 不绕过它。
- 只有管理员设为“伙伴和本人”的连接，才能转述所属人本人的话（`from: "owner"`），那时消息算作所属人发的，
  所属人在允许名单里时就是明确请求。
- 伙伴可以在资料里登记 CNB 用户名，仅作为执行器挑人的提示，**不做跨来源身份映射**（遵循 001 Domain model）。

## 改动清单

| 文件 | 内容 |
| --- | --- |
| `src/sources/kode.ts` | 来源 kind 与插件入口（`./kode-watch`）：注册 `/kode-link` 路由、写出执行器命令、上报健康 |
| `src/sources/kode/protocol.ts` | kode-link/1 的标识、请求结构、收件箱条目、密钥哈希 |
| `src/sources/kode/store.ts` | 配对记录、每个伙伴的收件箱（含长轮询唤醒）、会话记录，存在来源自己的 KV 上 |
| `src/sources/kode/trigger.ts` | 线程 / 渠道 / Trigger ID；伙伴消息转 Trigger |
| `src/sources/kode/http.ts` | 公开 API（伙伴密钥认证）与只在回环监听上响应的本地 API（执行器命令用） |
| `src/sources/kode-link.ts` | 执行器用的 `kode-link` CLI，构建为 `lib/kode-link.js` |
| `src/sources/kode/README.md` | 身份模型与协议参考 |
| `src/kv.ts`、`src/sources/host.ts`、`src/client/locales.ts` | 新增 KV 键、两个健康码、一个过滤原因及其中文文案 |
| `tsdown.config.ts`、`package.json`、`cordis.patch.yml` | 构建入口、导出 `./kode-watch`、bundle 中插入插件（**默认禁用**） |
| `docs/007-architecture.md` | 模块表与测试表登记 |
| `tests/kode.spec.ts`、`tests/bundle-patch.spec.ts` | 25 个新测试；bundle 插件列表加上 kode |

## 验证结果

在 `runtime/workbench-alpha3` + `superagent/workbench-alpha3`（Node 24.22.3、pnpm 11.28.5）上：

- `tests/kode.spec.ts` 25/25 通过，其中一个端到端用例：真实 HTTP 监听 + 插件 `apply` + 伙伴配对 + 执行器子进程运行
  `kode-link partners/send/thread` + 伙伴长轮询收件箱 + 回复 `done` 进入工单 Input。
- 全量 `vitest`：与打补丁前的基线相比**没有新增失败**（基线本身有 22 个测试文件失败，均与本补丁无关，
  多为 docs 表格与本机环境差异）。
- `pnpm typecheck`：没有新增错误（基线的错误都在 `src/client/*`，因本地只构建了 host 侧运行时库）。
- `pnpm build` 产出 `lib/kode-watch.js`、`lib/kode-link.js`，生成的执行器命令可直接运行。

## 启用步骤

1. 应用补丁并构建：`git apply 0001-kode-source.patch && pnpm build`。
2. 在 profile 的 `cordis.patch.yml` 里启用：

   ```yaml
   - id: dsh-superagent-kode
     disabled: false
   ```

3. 重启后在面板 **来源 → Kode 伙伴** 打开来源。
4. 伙伴发起配对后，来源健康状态会列出 `连接 ID (名字, 指纹)`；核对指纹后，把它填进“已批准的伙伴”，
   按需填写所属人和“可以代表”。
5. 在 **评估 → 每个来源 → Kode 伙伴** 里配置能发起工作的所属人，以及消息可以成为候选的伙伴。
6. 对外暴露：伙伴访问 `<managementOrigin>/kode-link/v1`。只想公开协议部分时，反向代理只放行 `/kode-link/v1/`。
   本地 API `/kode-link/local/*` 只在回环监听上、用每次启动轮换的本地密钥响应，伙伴的密钥打不开它。

## 需要作者确认的设计取舍

1. **路由对 DSH 是匿名的**（`auth: 'anonymous'`），认证完全由 kode-link 自己的密钥完成，不需要 DSH owner Cookie。
   这样伙伴拿不到 DSH 的任何管理权限；代价是 `/kode-link` 要单独放行。
2. **没有新增内置 skill**：`bundledSkills` / `composeSkill` 只认 feishu、github，扩展它要改核心提示词表。
   目前执行器的用法说明放在环境变量 `DSH_SUPERAGENT_KODE_CLI` 的描述和 `kode-link help` 里。
   如果希望像飞书一样有专门的 skill，建议由作者决定是否开放 `bundledSkills`。
3. **执行器需要主动 `orchestrator_thread_follow`** 交接会话线程，伙伴的回复才进入工单。`kode-link send` 的输出会打印这条命令。
   如果希望 send 时自动订阅，需要给本地 API 一个“当前工单”的可信来源（目前执行器环境里没有），可以后续讨论。
4. 伙伴的回复走的是“上下文订阅”，不会恢复已结束的工单（与 002 Authorization 对机器人消息的规定一致）。
