# P2-B2B-3.3B.2 — Real create_tag Remote Write E2E

```text
P2-B2B-3.3B.2 CREATE_TAG LOCAL REMOTE WRITE VERIFIED

STAGING AUTH: PASS
GRANT SCOPE: PASS
CREATE_TAG TOOL REGISTRATION: PASS
PROPOSAL PERSISTENCE: PASS
FIRST CONFIRMATION: PASS
SECOND CONFIRMATION: PASS
SQLITE TAG TRANSACTION: PASS
GET_WRITE_STATUS: PASS
PROPOSAL OWNERSHIP: PASS
NO DUPLICATE TAG: VERIFIED
NO UNAUTHORIZED RECORD WRITE: VERIFIED

STAGING WRITE GATE AFTER TEST: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

- 分支 `audit/remote-mcp-write-idempotency` @ `396a8817`；**零 commit / 零 push**
- 工作区 83 项（与开工基线一致；本轮无新增仓库文件）
- 主工作区未触碰；**零产品代码改动**

---

## 1. Git 基线

```text
/tmp/bp-audit · audit/remote-mcp-write-idempotency · 396a8817c0628b09e2935cd19c8fcdcc8be222ac
git status --short | wc -l → 83        git diff --check → 无输出
worktree：主工作区 5a53721b [promo/mcp-directory-submission]，本 worktree 396a8817
```

---

## 2. Staging 环境身份

| 项 | 实测 |
|---|---|
| PostgreSQL | `postgres:16-alpine`，库 `brewphase_staging` / 用户 `bp_staging`，`127.0.0.1:54330`；迁移 7 条 |
| Cloud | `:3001`，`env=staging`，`allowedHosts=["127.0.0.1:3001"]` |
| 实例标识 | 关闸实例 → 开闸实例 **gw_03cc3975** → Kill Switch 实例 **gw_9f88ee2b**（三次启动各不相同，证明不是旧进程在服务） |
| 测试用户 | `p2b2b332-staging-test-user`，`ad4b8f30…` |
| Device | `5d90326f…`，`status=active`，绑定同一 user |
| Desktop | 真实 Electron，`userData=/tmp/bp332/userData` |
| SQLite | `user_version=23`、49 表；基线 `tags=2`、`records=2`、`proposals=0` |

---

## 3. Grant Scope（最小权限）

| Grant | Client | Scopes |
|---|---|---|
| A（写入方） | `p2b2b332-client-a` | **`tags:create` + `proposals:read`** |
| B（对照） | `p2b2b332-client-b` | `proposals:read` |

- **没有** `records:create` / `records:update` / 任何 `*:read`；
- 实测授权效果：Client A 的 `tools/list` 只有 2 个工具（`get_write_status` + `create_tag`），**没有** `create_record`、`update_record`，也没有任何只读记录/标签工具——scope 过滤在工具面就生效，不是只在调用时报错。

---

## 4–5. tools/list 与 Schema

| 阶段 | Client A | Client B |
|---|---|---|
| Gate 关闭 | 1 个：`get_write_status` | 1 个：`get_write_status` |
| Gate 开启 | 2 个：`get_write_status` + `create_tag` | 1 个（无 `create_tag`） |

`create_tag` 的 `inputSchema` 实测：

```json
{"type":"object","properties":{"name":{"type":"string","minLength":1,"maxLength":40}},
 "required":["name"]}
```

与 Desktop 权威定义 `REMOTE_CREATE_TAG_SHAPE = { name: z.string().trim().min(1).max(40) }`（`tool-schemas.ts:63`）一致。

Tool Metadata 实测：`create_tag.annotations.readOnlyHint = false`，`get_write_status.annotations.readOnlyHint = true`（P2-B2B-4.1 修正后如实标注）。

---

## 6. Gate 决策

用真实 `dist/mcp-http/write-gate.js` + 真实 env 计算（与 Cloud 启动同一函数）：

| 阶段 | 决策 |
|---|---|
| 关闸基线 | `missing_enable_flag`（未设 enable/deployment/staging-url） |
| 开闸 | `enabled`（`staging-explicit` + `staging-isolated` + URL 逐字符相等 + `NODE_ENV=staging` + 无 kill switch） |
| 回滚 | `kill_switch` |

每次重启前都确认 **3001 端口已释放**再启动（P2-B2B-3.3B.1 的教训），并通过 `instanceId` 变化确认新进程在服务。

---

## 7. MCP create_tag 请求（唯一成功调用）

```json
{"name":"P2B2B332-REMOTE-CREATE-TAG-TEST"}
```

MCP 响应：

```json
{"status":"pending_approval","proposal_id":"dd80eeaf-030b-4157-b48e-6057ce0cf10b",
 "tool":"create_tag","expires_at":"2026-12-10T10:54:00.054Z",
 "executed":false,"next_action":"confirm_in_desktop","deduped":false}
```

---

## 8. WSS 派发

```text
Cloud: link_request_completed  deliveryId=req_d159abc0258b  tool=create_tag  ok=true  durationMs=2
Cloud: mcp_tool_call            tool=create_tag  status=ok  durationMs=7
       jti=LXFPr76a  grantId=d73401d4-32f3-4fbe-b02d-46b26af7a6ca
```

---

## 9. Pending Proposal

```text
SQLite：tags=2（未变）  目标标签不存在（name 查询 0 行）
proposals = [{p:"dd80eeaf", status:"pending_approval", tool_name:"create_tag", entity_id:null}]
```

→ 提案建立 ≠ 标签写入，两者用行数分开证明。

---

## 10. 第一次确认（真实 UI）

```text
点击前：title=远程写入请求  buttons=[✕, 拒绝, 允许写入]
        body=新建标签 / 标签名 P2B2B332-REMOTE-CREATE-TAG-TEST / 剩余 01:53
点击后：title=再确认一次    buttons=[✕, 返回, 确认写入]
        body=即将写入这台 Mac 的本地数据库：新建标签 · P2B2B332-REMOTE-CREATE-TAG-TEST
此刻 SQLite：tags=2，proposal 仍 pending_approval（零写入）
```

---

## 11. 第二次确认

点击「确认写入」→ 弹窗关闭（`{open:false}`）。

```text
tags: 2 → 3
新标签: {id: feb40dc5-5a9a-429d-9e84-3cd5589d628a, name: "P2B2B332-REMOTE-CREATE-TAG-TEST",
        created_at: 1796899930280}
proposal: {status: succeeded, entity_type: "tag", entity_id: "feb40dc5-…",
           created_at: 1796899920054, updated_at: 1796899930280}
```

`updated_at − created_at = 10 226 ms` —— 写入发生在**确认时刻**，不是提案时刻。

---

## 12–13. SQLite 结果与 entity_id 交叉验证

| 要求 | 实测 | 判定 |
|---|---|---|
| Tag 数量 2 → 3 | 3 | PASS |
| 新 Tag ID 唯一 | `feb40dc5…`，与两条基线不同 | PASS |
| 名称完全匹配 | 逐字符一致 | PASS |
| 创建时间合理 | 1796899930280 ≈ 确认时刻 | PASS |
| Owner/归属 | 库为该 userData 独占；提案 grant/client 与认证上下文一致 | PASS |
| Proposal entity_id = Tag ID | `entity_id` 与 `record_tags.id` 完全相同 | PASS |
| 无重复 Tag | 只有 1 条同名列 | PASS |
| 既有 2 条记录不变 | `records=2`，id/created_at 未变 | PASS |

---

## 14. get_write_status 真实查询

```json
{"ok":true,"status":"succeeded","proposal_id":"dd80eeaf-…","tool":"create_tag",
 "entity_type":"tag","entity_id":"feb40dc5-5a9a-429d-9e84-3cd5589d628a",
 "finished_at":1796899930280,"replayable":true,
 "may_have_committed":true,"retryable":false}
```

- `tool` 正确回显 `create_tag`；
- `entity_id` 与 SQLite 标签 ID 一致；
- 响应 **不含** `params` / `params_digest` / `grant_id` / `client_id` / 任何 token。

---

## 15. 跨 Grant 隔离

```text
Client B 查询 A 的 proposal → {"code":"NOT_FOUND","message":"proposal not found","retryable":false}
```

与「不存在的 proposal id」在同一实现里返回**逐字相同**的文案（P2-B2B-4.1 已用两用例对齐过），因此无法用错误差异探测存在性。

---

## 16. 重复查询无副作用

同一条提案连续查询 3 次后：

```text
tags=3   records=2   proposals=4（含后续用例）   status=succeeded（未变）
```

查询路径只有一条 SELECT，不写表、不推进状态、不建提案。

---

## 17. 参数与权限负向测试

| 用例 | 结果 |
|---|---|
| `{"name":"   "}`（trim 后为空） | `isError=true`，`Input validation error: name: Too small: expected string to have >=1 characters` |
| 41 字符名 | `isError=true`，`Too big: expected string to have <=40 characters` |
| 无 `tags:create` 的 Client B 直调 `create_tag` | **HTTP 403**（路由层 scope 预检，未进入派发） |
| **重名**（再次创建 `P2B2B332-REMOTE-CREATE-TAG-TEST`） | proposal `succeeded` 但 `entity_id` = **既有标签** `feb40dc5…`，`tags` 仍为 3 —— 符合 Schema 描述「existing tag with the same name is returned instead of duplicated」 |
| **过期提案** | 120s 后卡片显示「这条请求已过期，不能再执行。」，`允许写入` 按钮 **disabled**（`CLICK disabled`），`tags` 仍 3 |

### 一个必须报告的实现差异：伪造身份字段是「被剥离」而不是「被拒绝」

用 `{"name":"…","grant_id":"forged","user_id":"u2"}` 调用，**没有报错**，而是正常创建了提案。追查后确认原因与安全性：

- Cloud 的工具 `inputSchema` 是 `z.object({name})`（与 Desktop 本地权威 schema 同构，默认 strip），SDK 在进入 handler 前就把未知键**剥掉**了；
- 因此 Desktop 侧 `.strict()` 的「显式拒绝」在 MCP 链路上**不可达**（它仍是 non-MCP 路径的纵深防御）；
- 锻造值**没有任何效果**：该提案的 `grant_id` 落库为真实认证值 `d73401d4…`，不是 `"forged"`；`client_id` 亦然。

进一步做了**参数摘要级证明**：同名调用两次，第二次额外塞 `grant_id`/`user_id` → 返回**同一个 proposal id 且 `deduped:true`**（`2365e678…`）。说明多余键既没进摘要、也没能改变归属。

**定性**：安全上等价（伪造字段零影响），但与 P2-B2B-1 冻结的「Remote 边界显式拒绝未知键」在**错误语义**上不一致。本轮不改 Cloud schema（改了会与「Cloud schema 必须与 Desktop 权威 schema 逐字段一致」的既有测试冲突），记为已知差异，处理建议见 §21。

---

## 18. Kill Switch

以 `BREWPHASE_REMOTE_WRITE_KILL_SWITCH=1` 重启（新实例 `gw_9f88ee2b`，端口确认释放）：

```text
Desktop: [remote] write_policy disabled: invalidated 2 pending proposal(s)
```

| 检查 | 结果 |
|---|---|
| `tools/list`（Client A） | 1 个：只有 `get_write_status` |
| 直调 `create_tag` | `-32602 Tool create_tag not found` |
| 旧 `succeeded` 提案查询 | 正常返回 `succeeded` + 正确 `entity_id` |
| 在途 2 条 pending | → `expired` + `invalidation_reason=remote_write_disabled` |
| tags / records | 3 / 2，未变 |

---

## 19. 清理

| 项 | 结果 |
|---|---|
| Desktop 9491 / Cloud 3001 / PG 54330 | 全部 closed |
| `brewphase-*` 容器 | 0 个（staging 库已删除） |
| `/tmp/bp332`、`/tmp/bp332-fixture`、一次性 `staging.env`(600) | 已删除 |
| 测试 user / session / device / 两个 grant | 随整库删除 |
| 可复用凭证 | 未保留 |
| 最终 SQLite（删除前） | `user_version=23`、49 表、`tags=3`、`records=2`、`proposals=4`；`wal_checkpoint(TRUNCATE)` 后 700416 字节，`sha256=eb3880838c5dba8426804bb421df84c169c3…` |
| 生产 `/health` | 200 |
| 工作区 | HEAD `396a8817`、83 项、`diff --check` 干净 |

---

## 20. Production 隔离

未修改 Cloud 部署文件 / `allowed_tools` / scope 常量；未连生产库；未用生产密钥（Staging 的 `JWT_SIGNING_KEY` 为一次性随机值）；生产仅只读 `GET /health`。

---

## 21. FAIL / BLOCKED / NOT RUN

**FAIL：无。**

**NOT RUN（有意）**

1. **`update_record`** —— 任务书明确排除。
2. **真实崩溃导致的 `outcome_unknown`** —— 会污染隔离库；语义已在 P2-B2B-4.1 用状态机 fixture + 序列化测试覆盖。
3. **Grant 与 User 不匹配的实机构造** —— 需要篡改库内绑定，属「人为破坏隔离环境」；该路径由 `boundUserId` 校验与既有单测覆盖。

**已知差异（本轮新发现）**

- **伪造身份字段在 MCP 边界被剥离而非拒绝**（§17）。安全等价，但与冻结的错误语义不一致。建议二选一：
  - 若坚持「显式拒绝」，需让 Cloud 的三个写工具 schema 也 `.strict()`，并同步调整「Cloud 与 Desktop schema 逐字段一致」的测试口径（Desktop Local 需保持 strip 兼容）；
  - 若接受「剥离即安全」，则在契约文档里把这句话改成「未知键被丢弃，永不参与身份或摘要」，避免后人误以为有拒绝逻辑。

**已知限制**

- 过期提案的 `mcp_write_operations.status` 仍是 `pending_approval`（惰性过期：确认时或启动扫描才落 `expired`）。UI 已禁用并明示「已过期」，但**数据库层面不会因时间流逝自动变状态**——若未来有客户端绕过 UI 直接查库语义，需要显式 sweep。
- 重名创建会「成功」但复用既有标签（`entity_id` 指向旧标签）。对 AI 来说这是隐性合并；当前只在 Schema 描述里说明，响应里没有 `deduped_by_name` 之类标记。

---

## 22. 本轮修改文件

**无产品代码改动。** 仅落地本报告：`Desktop/docs/REMOTE_MCP_WRITE_P2B2B332_CREATE_TAG_E2E_REPORT.md`。
测试与端到端脚本全部在 `/tmp` 一次性目录，收尾已删除。

---

## 23. 下一阶段建议

1. 做 `update_record` E2E：重点验 `expected_updated_at` 乐观锁与 `STALE_RECORD` 拒绝（需要 `records:update` + 读 scope 才能先取时间戳）。
2. 决策 §17 的差异：我倾向「改契约措辞」而不是改 Cloud schema——因为 `additionalProperties:false` 会让部分 MCP 客户端在参数校验阶段直接失败，而 strip 的行为对 AI 更宽容且同样安全。
3. 给已过期但仍是 `pending_approval` 的行加一个轻量 sweep（启动时已有 `recoverOnStartup`，可扩展为「启动 + 每次 list 前」），避免库内状态与 UI 长期不一致。
