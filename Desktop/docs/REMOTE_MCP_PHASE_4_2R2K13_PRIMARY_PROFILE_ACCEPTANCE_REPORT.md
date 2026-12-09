# Phase 4.2-R2K13 — 合并 test / Desktop 重启 / 主档案真机验收

> 结论：**Grok 已真实读取个人主档案 26 条记录**。Git 已合并并推送 `test`；Desktop 以 `test` 源码 + 主档案目录 + 生产 Cloud 地址启动（打包版受沙箱限制未产出，改用 dev 模式，规格在 §3 说明）；Google 身份与 Grok Grant 同为一个用户；三个使用场景均返回真实内容；六表 SHA-256 前后完全一致。
>
> 未修改生产代码；未写入业务数据；未用 R2K10 夹具冒充主档案。

---

## 1. Git 集成（PASS）

| 项 | 值 |
|---|---|
| 合并前 `test` / `origin/test` | `1fc353d71e63f1c955c72fcbce4f0856f7afe7a9` |
| 备份分支 | `backup/test-before-r2k13` → `1fc353d7` |
| 合并方式 | `--ff-only ops/remote-mcp-phase-4-2r2k12-grok-staging-preregistration` |
| 合并后 | `8b203169613e6536d745d71ac9cb1a54340d13ce` |
| 报告提交 | `e3a1a0a6efaf3ee42f2d4ae478ef3711c1097330`（已推送） |
| `origin/test` | 与本地一致，非 force |

规模说明：该分支相对 `test` 为 **60 commits / 141 文件 / +15946 −257**，带入的是整条 Remote MCP 实现（OAuth、CIMD 预注册、八工具、WSS 转发），**不是"只加报告"**——只有相对 R2K11 时才是纯报告。

## 2. 合并后验证（真实退出码）

| 检查 | 命令 | 结果 |
|---|---|---|
| Cloud 类型 | `npx tsc --noEmit` | **exit 0** |
| Cloud OAuth 测试 | `npx vitest run tests/mcp-oauth` | **exit 0**，40 文件 / **959 passed** |
| Desktop 类型 | `pnpm typecheck` | **exit 0** |
| Desktop MCP 测试 | `npx vitest run -t "mcp"` | **exit 0**，6 文件通过 |

未执行：Desktop 全量 `pnpm test`、`pnpm e2e`（含 R2K5 起的既有失败）。

## 3. Desktop 客户端（PASS，以 dev 模式达成）

打包路径受阻，改用源码模式，但**数据源与 Cloud 地址都正确**：

| 尝试 | 结果 |
|---|---|
| `pnpm dist:dir`（默认目录） | 失败：删除 `release/mac-arm64.tmp`（282 文件）被沙箱 `SAFE_DELETE_BULK_CONFIRM_REQUIRED` 拒绝 |
| `release-r2k13` 目录 | 产出 `.app` 但超过单次命令 10 分钟上限，签名中断；启动报 `bad option: --no-sandbox` |
| 现有 `--user-data-dir` 方案 | 被该构建拒绝（`bad option`） |
| **`pnpm dev` + 环境变量** | **成功** |

启动参数（三个都是必需的）：

```
env -u ELECTRON_RUN_AS_NODE \
  ELECTRON_DISABLE_SANDBOX=1 \
  BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com \
  BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/brewphase-desktop" \
  pnpm dev -- --no-sandbox --disable-gpu --remote-debugging-port=9333
```

- `ELECTRON_RUN_AS_NODE=1` 会让 Electron 退化为 Node（报 `registerSchemesAsPrivileged` undefined）；
- 默认 Cloud 地址是 `http://127.0.0.1:3000`（`DEFAULT_CLOUD_BASE_URL`），必须用官方覆盖变量指向生产；
- 沙箱在此环境不可用，需 `--no-sandbox --disable-gpu`。

启动后实测：`cloudBaseUrl=https://api.phase.commitbrew.com`，`userData` 为主档案，进程持有主库文件（`lsof` 可见）。

## 4. 主档案真实性（PASS）

| 表 | 行数 | 测试前 SHA-256 | 测试后 SHA-256 | 结果 |
|---|---:|---|---|---|
| records | **26** | `c5fbe6c23a989abc` | `c5fbe6c23a989abc` | 一致 |
| record_tags | 6 | `c2a37ce143703533` | `c2a37ce143703533` | 一致 |
| beans | 7 | `360d34d33803b4c9` | `360d34d33803b4c9` | 一致 |
| brews | 5 | `3a2246663dbdf467` | `3a2246663dbdf467` | 一致 |
| tastings | 6 | `dc67d1864250eb7f` | `dc67d1864250eb7f` | 一致 |
| canvases | 2 | `2b09b3753882058d` | `2b09b3753882058d` | 一致 |

`diff` 为空。画布名与节点数与本机库一致：`我想建立怎样的生活？` = 3 节点，`我的咖啡探索` = 4 节点。

## 5. 身份与设备（PASS）

| 项 | 值 |
|---|---|
| Desktop 登录 | `state=signed-in`，`provider=google`，用户前缀 `b86cd8c1` |
| Grok Grant 所属 | `0f80c194` → 用户前缀 `b86cd8c1`（**同一用户**） |
| 设备 | `f2780736`，`linkState=online` |
| Cloud `/ready` | `connection_count=1` |

夹具设备已离线，本轮不存在"读错设备"的可能。

## 6. 三个使用场景（PASS，原文摘录）

**A 个人记录**：`总条数：26`；按标签归类为 开发(2)、文章(1)、视频(2)、到访(2)、人生(1)、随记(2)，无标签 16；列出真实标题 `NiftyTreeStudios/Bean-Juice`、`Standart`、`Me at the zoo`、`％Arabica 武康路店`、`Onibus Coffee 中目黒`、`换城市之后`、`google/agents-cli` 等。

**B 咖啡数据**：`beans 7 / brews 5 / tastings 6`；豆名 `Kenya AA`、`Colombia Pink Bourbon`、`Rwanda Nyungwe`、`Panama Geisha`、`Brazil Cerrado`、`House Espresso`、`Ethiopia Guji`；最近冲煮 `Ethiopia Guji / V60 / 92℃ / 18g 粉 : 300g 水`，并附带磨豆机 `司令官 C40`、研磨度 `22 格`、`128 秒`、评分 `3`。

**C 知识画布**：`2 块`——`我想建立怎样的生活？`（3 节点 / 0 注释）、`我的咖啡探索`（4 节点 / 0 注释）；`get_canvas` 返回的真实节点标题含 `NiftyTreeStudios/Bean-Juice`、`一杯手冲的时间`、（空标题）、`％Arabica 武康路店`。

## 7. 八工具矩阵

| 工具 | 本轮是否调用 | Cloud 状态 | 备注 |
|---|---|---|---|
| `search_records` | 是 | ok | 返回 26 条 |
| `get_record` | **否** | — | 本轮未触发（场景都以列表+归类完成），标 NOT RUN |
| `list_record_tags` | 是 | ok | 6 个标签 |
| `list_beans` | 是 | ok | 7 |
| `list_brews` | 是 | ok | 5 |
| `list_tastings` | 是 | ok | 6 |
| `list_canvases` | 是 | ok | 2 |
| `get_canvas` | 是 | ok | 4 节点 |

Cloud 统计：7 类工具各 1 次、`grantId=0f80c194`、**errors=0**。`get_record` 在本轮场景中未被 Grok 触发，**不记为通过**。

## 8. 只读与副作用

- 六表 SHA-256 前后逐表一致（见 §4）；
- Cloud 侧仅新增 `mcp_tool_call` 审计与 session，属预期系统记录；
- 未创建/修改/删除任何业务对象；
- 主库在启动前已备份到 `/tmp/r13-main-backup.db`（737,280 字节）；启动时的迁移为幂等 `CREATE TABLE IF NOT EXISTS`，行数与哈希未变。

## 9. 未完成与风险

| 项 | 状态 |
|---|---|
| `get_record` 真实调用（主档案） | **NOT RUN** |
| 打包版 Desktop（`.app`）在真实安装路径运行 | **BLOCKED**（沙箱限制，dev 模式替代） |
| ChatGPT Connector | **BLOCKED** |
| 负例 F / G | **NOT RUN** |
| dev 模式与打包模式差异 | 需在普通终端构建一次 `.app` 复核，避免"仅 dev 通过" |

## 10. 证据分级

| 结论 | 依据 |
|---|---|
| Git 合并推送 | 本地/远程同 SHA `e3a1a0a6` |
| 测试通过 | 四份真实退出码 0，959 tests |
| 客户端读主档案 | `account.status` + `lsof` 持库 + 26 条标题 |
| 同用户 | `b86cd8c1`（Desktop）== Grant 所属 |
| 三场景真实 | Grok 原文含库中独有字段（C40、22 格、128 秒、画布节点标题） |
| 只读 | 六表哈希 diff 为空 |
| `get_record` | **无证据（NOT RUN）** |
