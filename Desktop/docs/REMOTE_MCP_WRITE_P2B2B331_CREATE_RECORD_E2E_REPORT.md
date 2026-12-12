# P2-B2B-3.3B.1 — First Real Remote Write: create_record

```text
P2-B2B-3.3B.1 CREATE_RECORD LOCAL REMOTE WRITE VERIFIED

LOCAL STAGING: VERIFIED
WRITE GATE: VERIFIED
GRANT SCOPE: VERIFIED
MCP TOOL CALL: PASS
CLOUD DISPATCH: PASS
WSS DELIVERY: PASS
PROPOSAL PERSISTENCE: PASS
FIRST CONFIRMATION: PASS
SECOND CONFIRMATION: PASS
SQLITE TRANSACTION: PASS
FINAL MCP RESPONSE: PASS
NO DUPLICATE WRITE: VERIFIED

WRITE GATE AFTER TEST: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

- 分支 `audit/remote-mcp-write-idempotency` @ `396a8817`；**零 commit / 零 push**
- 收尾工作区 **79 项**（与开工基线一致；本轮无新增仓库文件）
- 主工作区 `promo/mcp-directory-submission` 未触碰；生产仅只读 `/health` 探测

---

## 1. Git 基线

```text
$ pwd / branch / HEAD
/tmp/bp-audit
audit/remote-mcp-write-idempotency
396a8817c0628b09e2935cd19c8fcdcc8be222ac

$ git status --short | wc -l   → 79
$ git diff --stat | tail -2    → 29 files changed, 1222 insertions(+), 83 deletions(-)
$ git diff --check             → 无输出
$ git worktree list            → 主工作区 5a53721b [promo/mcp-directory-submission]；本 worktree 396a8817
```

---

## 2. Staging 环境身份

| 项 | 实测 |
|---|---|
| PostgreSQL | 容器 `postgres:16-alpine`，库 `brewphase_staging` / 用户 `bp_staging`，`127.0.0.1:54330`；`current_database()/current_user` 实测匹配 |
| 迁移 | `node dist/scripts/migrate.js` → 7 条 drizzle 迁移 |
| Cloud | `:3001`，启动日志 `"env":"staging"`、`allowedHosts:["127.0.0.1:3001"]` |
| 测试用户 | `display_name = p2b2b33b1-staging-test-user`，`id=9432c1b6…` |
| Device | `id=fc5abef9…`、`status=active`、`token_issued_at` 非空、`user_id=9432c1b6…` |
| Grant | `id=bb6df200…`、`revoked_at IS NULL`、`scopes=[records:read,tags:read,coffee:read,canvas:read,records:create]` |
| Desktop | 真实 Electron 主进程，`userData=/tmp/bp331/userData`（临时根内） |
| SQLite | `brewphase.db`，`user_version=23`、49 表，基线 `records=2`、`record_tags=2` |
| 凭证 | Fixture 新生成 refresh token（32 字节随机），与历史会话无复用；`credentials.json` `-rw-------` |

**身份交叉核对**：Desktop `boundUserId` = Cloud `mcp_devices.user_id` = `9432c1b6…`；Grant `user_id` 同值。无生产关联。

---

## 3. Write Gate 实际配置与决策

Gate 判定函数 `cloud/src/mcp-http/write-gate.ts:45-72`（未改动）。本轮用**真实 dist 函数 + 真实 env 文件**计算决策，共三次：

| 阶段 | 关键输入 | 决策 |
|---|---|---|
| 关闭（基线） | `NODE_ENV=staging`，其余 gate 变量未设置 | `{"enabled":false,"reason":"missing_enable_flag"}` |
| 开启 | `+ ENABLE=staging-explicit + DEPLOYMENT_KIND=staging-isolated + STAGING_BASE_URL=http://127.0.0.1:3001` | `{"enabled":true,"reason":"enabled"}` |
| 回滚 | 追加 `KILL_SWITCH=1` | `{"enabled":false,"reason":"kill_switch"}` |

其余条件同时成立：`BASE_URL` 与 `STAGING_BASE_URL` **逐字符相等**；`NODE_ENV` 精确 `staging`（非 `!==production`）；Cloud 只监听 127.0.0.1。

**没有修改 Gate 判定逻辑**，只改本机一次性 env 文件（600，已删除）。

---

## 4. 授权 Scope

Cloud 侧实际读取的是 Grant 原始 scopes（`dispatch-guard.ts:202-206` 明确注释：不能用只读 4 件套的 `filterScopes`，否则写 scope 会被抹掉）。

| Scope 来源 | 值 |
|---|---|
| `mcp_grants.scopes` | `records:read, tags:read, coffee:read, canvas:read, records:create` |
| `mcp_sessions.issued_scope` | 同上（MCP token 的 scope claim） |
| Desktop `grant.scopes`（WSS 下发） | 仅 4 个只读——`filterScopes` 的结果；写 scope 只在 Cloud 判定 |
| Cloud `effectiveScopes` | token scope ∩ session.issued_scope ∩ grant.scopes |

只加了 `records:create` 一项写权限，**没有**给 `records:update` / `tags:create`。

---

## 5. tools/list 结果（Gate 前 / 后对照）

| 场景 | 数量 | 含 create_record | 含 update_record / create_tag |
|---|---|---|---|
| Gate 关闭 | **8** | 否 | 否 |
| Gate 开启 | **9** | **是** | 否（Grant 无对应 scope，被 scope 过滤） |
| Kill Switch | **8** | 否 | 否 |

Gate 开启时 `create_record` 的 `inputSchema`（截取）：

```json
{"type":"object","properties":{
  "carrier":{"type":"string","enum":["link","text"]},
  "title":{"type":"string","maxLength":500},
  "note":{"type":"string","maxLength":20000},
  "url":{"type":"string","maxLength":2000},
  "tag_ids":{"type":"array","items":{"type":"string","format":"uuid"},"maxItems":20},
  "idempotency_key":{"type":"string","minLength":1,"maxLength":200}}}
```

与 Desktop 权威定义（`shared/mcp/tool-schemas.ts`）一致；Cloud 侧另有一致性单测逐字段深比较（`tests/mcp-http/write-tools.test.ts`，此前阶段已通过）。

**未注入任何身份字段**：请求体只有 `carrier / title / note / idempotency_key`，没有 `user_id / grant_id / device_id / approved / confirm / auto_approve`。

---

## 6. create_record 请求（唯一一次）

```json
{"carrier":"text",
 "title":"P2B2B33B1-REMOTE-CREATE-TEST",
 "note":"这是第一笔真实 Remote Write：经 Cloud → WSS → Desktop Proposal → 两步确认后落库。",
 "idempotency_key":"p2b2b33b1-remote-create-1"}
```

只调用一次，没有循环重试。

---

## 7. Cloud 派发与 WSS 传输

```text
Cloud: {"msg":"link_request_completed","deliveryId":"req_1d89920231a0","tool":"create_record","ok":true,"durationMs":3}
Cloud: {"msg":"mcp_tool_call","tool":"create_record","status":"ok","durationMs":8,"jti":"50q-Q0K8","grantId":"bb6df200-8ad4-485b-9714-94d2360ebff2"}
```

WSS 侧证据：同一连接的 `link_established device=fc5abef9 grants=1`（重启后 `instanceId=gw_a72be2c5`），派发 `ok:true` 表示 Desktop 真的回了 res 帧（不是超时/离线）。

---

## 8. Proposal 持久化

MCP 返回（`structuredContent` 原文）：

```json
{"status":"pending_approval",
 "proposal_id":"773df7e4-f366-4f96-9ed7-d8ab2a14f396",
 "tool":"create_record",
 "expires_at":"2026-12-10T10:33:44.598Z",
 "executed":false,
 "next_action":"confirm_in_desktop",
 "deduped":false}
```

SQLite 实测（此刻）：

```text
records = 2                     ← 业务表未变
test-record-exists = 0          ← 目标记录尚不存在
proposals = [
  {status: pending_approval, tool_name: create_record,
   grant_id: bb6df200-…, client_id: p2b2b33b1-smoke-client, digest: d3a58c399e82}
]
```

→ **proposal 建立 ≠ 业务写入**，两者已用行数分开证明。

---

## 9. 第一次确认（真实 UI）

CDP 只驱动真实 DOM 控件（`button.click()`），没有调用任何内部服务。

**点击前**：

```text
title: 远程写入请求
buttons: [✕, 拒绝, 允许写入]
body: 来自已授权的 AI 客户端…客户端 p2b2b33b… / 授权 bb6df200…
      新建记录 / 类型 文字 / 标题 P2B2B33B1-REMOTE-CREATE-TEST / 剩余 01:52
```

**点击「允许写入」后**：

```text
title: 再确认一次
buttons: [✕, 返回, 确认写入]
body: 即将写入这台 Mac 的本地数据库：新建记录 · P2B2B33B1-REMOTE-CREATE-TEST / 剩余 01:52
```

**此刻 SQLite**：`records=2`、`proposal.status=pending_approval` —— 复核态零写入，符合 P2-B1.1 的安全性质。

---

## 10. 第二次确认与事务结果

点击「确认写入」后弹窗关闭（`{open:false}`）。SQLite 实测：

```text
records = 3

{id: d46ecac9-1412-4473-a2b0-d22d2d83fe6b,
 title: P2B2B33B1-REMOTE-CREATE-TEST,
 note: 这是第一笔真实 Remote Write：经 Cloud → WSS → Desktop Proposal → 两步确认后落库。,
 carrier: text,
 created_at: 1796898716903}

proposals = [{proposal_id: 773df7e4…, status: succeeded,
              entity_type: record, entity_id: d46ecac9-…,
              last_error_code: null, result_digest: 15e26173c334…}]
```

**时间证据**（证明写入发生在确认时刻而非提案时刻）：

| 字段 | 值 |
|---|---|
| `created_at` | 1796898704598（= 10:31:44.598Z，与 `expires_at` 同源） |
| `updated_at` | 1796898716904 |
| 差值 | **+12 306 ms**（= 两次点击之间的时间） |

---

## 11. SQLite 真实结果逐项验证

| 要求 | 实测 | 判定 |
|---|---|---|
| Record 数从 2 → 3 | 3 | PASS |
| 新 Record 标识唯一 | `d46ecac9-…`，与两条基线不同 | PASS |
| 标题正确 | 与请求逐字符一致 | PASS |
| 内容正确 | 与请求 `note` 逐字符一致 | PASS |
| 创建时间合理 | 1796898716903 ≈ 确认时刻 | PASS |
| 归属正确 | 库为该 userData 独占，proposal 的 grant/client 与请求上下文一致 | PASS |
| Proposal 终态 | `succeeded` + `entity_id` 指向新记录 | PASS |
| 无重复 Record | 仅 1 条新记录；`records=3`（非 4） | PASS |
| 原记录未变 | 两条基线 `id/created_at` 完全未变 | PASS |

**三方一致性**：MCP 请求参数 → proposal `params_digest=d3a58c399e82`（由 strict 校验后的参数计算）→ SQLite 记录字段，逐项吻合。

---

## 12. MCP 最终响应

本阶段采用冻结的方案 C（立即返回 pending，不阻塞等待人工确认），因此 **MCP 侧只有一次响应**，即 §8 的 `pending_approval`；写入后的真实状态由 Desktop 本地持有：

| 状态 | 可观察位置 | 本轮值 |
|---|---|---|
| `pending_approval` | MCP `structuredContent` | 是（返回给客户端） |
| `approved` | 仅事务内瞬时 | 不可外部观察（同步事务） |
| `executing` | 仅事务内瞬时 | 不可外部观察 |
| `succeeded` | SQLite `mcp_write_operations` | **是**（终态） |
| `rejected` / `expired` / `failed` / `outcome_unknown` | SQLite / UI | 本轮未出现（另有一条 expired，见 §14） |

`get_write_status` 工具仍未注册（归 P2-B2B-4），所以「AI 事后查询最终状态」目前只能靠只读工具核实业务数据——这一点在报告里如实标注，不宣称已闭环。

**没有**把 pending 描述成写入成功：MCP 响应里 `executed:false`。

---

## 13. 异常处理：一次真实的操作失误（非产品缺陷）

关闭 Gate 时我先 `kill -TERM` 再 `sleep 2` 启动新进程，**没有验证端口是否释放**，新进程 `EADDRINUSE` 启动失败，实际仍在服务的是旧（Gate 开启）实例。因此第一次「Kill Switch 后仍可创建提案」的观测**是无效实验**，不是产品缺陷：

```text
Error: listen EADDRINUSE: address already in use :::3001
```

修正后（等端口真正释放再启动）：

```text
{"msg":"server_listening","instanceId":"gw_76119dbe"}   ← 新实例
tools/list → 8（无 create_record）
tools/call create_record → {"code":-32602,"message":"Tool create_record not found"}
```

这次失误留下一条真实副产品：无效实验期间创建的那条 pending 提案（`1ee571dd…`），在策略帧真正关闭时被作废——

```text
Desktop 日志: [remote] write_policy disabled: invalidated 1 pending proposal(s)
DB: {proposal_id: 1ee571dd…, status: expired, invalidation_reason: remote_write_disabled, entity_id: null}
records 仍为 3（没有第 4 条）
```

→ 顺带验证了 P2-B2B-3.2 的失效链路在**真实进程**上生效，且失效不产生业务写入。

**操作教训**（已写入报告供后续阶段复用）：停旧实例必须验证端口释放，否则会得到「开关已关闭但旧策略仍在服务」的假象——这正是多实例部署里最危险的一类误判。

---

## 14. Gate 关闭复核

| 检查 | 结果 |
|---|---|
| Gate 决策 | `{"enabled":false,"reason":"kill_switch"}` |
| tools/list | 8，无写工具 |
| 直接 tools/call create_record | `-32602 Tool create_record not found` |
| 新增提案 | 无（`1ee571dd` 是无效实验期产物，已 expired） |
| 业务表 | `records=3`，未因关闭动作变化 |
| 旧 pending 提案 | 被 `write_policy` 帧置 `expired`，`invalidation_reason=remote_write_disabled` |

---

## 15. Production 隔离证据

| 维度 | 证据 |
|---|---|
| 配置 | 未改任何 Cloud 部署文件；`cloud/deploy/` 零改动；`allowed_tools` 未改 |
| 密钥 | Staging 用一次性随机 `JWT_SIGNING_KEY`；生产 token 从未取得 |
| 数据 | 全部写入发生在 `/tmp/bp331/userData/brewphase.db`（已删除） |
| 网络 | Cloud 只监听 `127.0.0.1:3001`；生产仅只读 `GET /health` → 200 |
| 写权限 | 生产 Gate 本轮从未开启；本轮未连生产库、未建生产提案 |

---

## 16. 清理结果

| 项 | 结果 |
|---|---|
| Desktop（9471） / Cloud（3001） / PG（54330） | 全部停止，端口 closed |
| `brewphase-staging-db` | 已删除，0 个 staging 容器 |
| 测试 user / session / device / grant | 随整库删除 |
| `/tmp/bp331`、`/tmp/bp331-fixture`、`staging.env`(600) | 已删除 |
| 可复用凭证 | 未保留（refresh token / device token / 私钥随目录删除） |
| 生产 `/health` | 200 |
| 工作区 | HEAD `396a8817`、79 项、`diff --check` 干净 |

**证据口径修正**：SQLite 处于 WAL 模式，直接 `shasum brewphase.db` 只覆盖 4KB 头页（上一份报告里的 `.db` 哈希就是这种无效摘要）。本轮先 `PRAGMA wal_checkpoint(TRUNCATE)` 再取摘要：

```text
checkpoint: [{"busy":0,"log":0,"checkpointed":0}]
file: 700416 bytes
sha256: f4578842cf78a647866c2b2c44eff424372a62a5…
rows: records=3, proposals=2
```

---

## 17. FAIL / BLOCKED / NOT RUN

**FAIL：无**（唯一一次「Kill Switch 无效」经定位为我方重启未验端口，修正后通过）。

**NOT RUN（任务书 §12 明确排除）**：`update_record`、`create_tag`、Grant 撤销竞态、Kill Switch 对已存在 pending 的**主动**失效（本轮是策略帧副作用触发的，非专项设计验证）、多客户端重复调用、SIGKILL、事务中断、并发写、公网 Staging、Google OAuth。

**PARTIAL（已做但有边界）**：

1. **`approved` / `executing` 不可外部观察**——同步事务内瞬时状态，只有终态可查；这是架构事实，不是验证缺口。
2. **AI 无法事后查询最终状态**——`get_write_status` 未注册（B2B-4），目前只能靠只读工具核实业务数据。
3. **`update_record` / `create_tag` 未验证**——Grant 未授权，`tools/list` 也不暴露，符合最小权限。

---

## 18. 结论

`create_record` 的完整链路已在**本机隔离 Staging** 上跑通，且每一步都有可复核证据：

```text
MCP tools/call（1 次）
  → Cloud Gate=enabled + dispatch guard（scope/grant/device/capability）
  → WSS req（deliveryId req_1d89920231a0，ok:true）
  → Desktop 身份校验 → 写分流 → Proposal（pending_approval，零写入）
  → 真实 UI 第一次点击（复核态，零写入）
  → 真实 UI 第二次点击（事务提交，records 2→3，proposal succeeded）
```

关键安全性质全部成立：pending ≠ 写入成功；两步确认缺一不可；关闭 Gate 后新写被拒且旧 pending 被作废；无重复写入。

**下一阶段建议**（未在本轮执行）：

1. 注册 `get_write_status`（B2B-4），让 AI 能查询最终状态——当前是最大的体验缺口。
2. 用同一套栈验证 `update_record`（含 `expected_updated_at` 乐观锁）与 `create_tag`。
3. 专项验证「Gate 关闭时**主动**失效已存在 pending」（本轮只是副作用）。
4. 再考虑 SIGKILL / 并发 / 多客户端与公网 Staging。
