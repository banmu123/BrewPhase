# P2-B2B-3.3B.3 — Real `update_record` Remote Write E2E

**终态：`P2-B2B-3.3B.3 UPDATE_RECORD LOCAL REMOTE WRITE VERIFIED`**

| 项 | 值 |
|---|---|
| 工作区 | `/tmp/bp-audit`（`Desktop/` + `cloud/`） |
| 分支 | `audit/remote-mcp-write-idempotency` |
| HEAD | `396a8817`（本轮零 commit / 零 push / 零产品代码改动） |
| 基线工作区 | 88 项 → 89 项（仅新增本报告） |
| 主工作区 | `promo/mcp-directory-submission` 未触碰 |
| Production | 未部署、未改配置、Write 关闭 |

本轮**只验证 `update_record`**，没有修改任何三个写工具的实现，也没有新增工具。全部测试脚本落在 `/tmp` 一次性目录，收工已删。

---

## 1. Git 基线

```text
$ pwd                        → /tmp/bp-audit
$ git branch --show-current  → audit/remote-mcp-write-idempotency
$ git rev-parse HEAD         → 396a8817c0628b09e2935cd19c8fcdcc8be222ac
$ git status --porcelain | wc -l → 88（开工）/ 89（收工，仅 + 本报告）
$ git diff --check           → 无空白错误
$ git worktree list          → 主工作区仍在 promo/mcp-directory-submission，未切分支
```

零产品代码改动的客观证据：

```text
$ find Desktop/src cloud/src Desktop/tests cloud/tests -newermt '-70 minutes' -type f
（空）
```

---

## 2. Scope 最小权限

Grant A 只含两项：

```text
records:update
proposals:read
```

**没有** `records:create` / `records:read` / `tags:create` / `tags:read` / `coffee:read` / `canvas:read`。

| 期望 | 实测 |
|---|---|
| `records:update` 能改已授权记录 | 是（§12） |
| `proposals:read` 能查自己发起的提案 | 是（§14） |
| 无 `records:read` → 读工具不出现 | `get_record` / `search_records` / `list_record_tags` 全部不在 `tools/list`，直调 403 |
| 无 `records:create` → 不能建记录 | `create_record` 不出现，直调 403 |
| 无 `tags:create` → 不能建标签 | `create_tag` 不出现，直调 403 |

**没有为了让工具显示而扩大任何权限。**

---

## 3. Staging 身份与数据库隔离

| 项 | 值 |
|---|---|
| PostgreSQL | 独立容器 `brewphase-staging-db`，`127.0.0.1:54330`，库 `brewphase_staging` |
| Cloud | 本机 `127.0.0.1:3001`，`BASE_URL=http://127.0.0.1:3001` |
| Cloud 实例 | 关闸 `gw_9ec91bff` → 开闸 `gw_6e175c54` → Kill Switch `gw_bc928664`（三个不同实例，非复用） |
| 测试用户 A（本机所有者） | `3a06ca32-9782-41e0-9f83-2cc7d36edeb8` |
| 测试用户 B（跨账号用） | `84688c6e-f98f-448c-a8ee-55ccbd96f7ee` |
| Device | `4d37187f…`（本轮新配对，仅绑定用户 A） |
| Grant A | `6450a9ce-2e5d-4a79-b1fa-f2ffe1387ef3` |
| Grant B | `0871b89a-2faa-4141-81ca-baf4640ecaca`（用户 B，无在线设备） |
| Desktop | 真实 Electron 主进程，独立 userData `/tmp/bp333/userData`（0700） |
| SQLite | `/tmp/bp333/userData/brewphase.db`，`user_version=24` |
| 凭证 | **全部一次性新生成**：refresh token / auth_session / device 密钥 / grant / mcp_session / access token（900s） |

---

## 4. Write Gate 决策

读取的是当前实现（`evaluateRemoteWriteGate`：`NODE_ENV` + 显式 enable + deployment kind + staging base url + kill switch），不是照历史环境变量猜。

**关闸基线**（实例 `gw_9ec91bff`）：

```text
tools/list          → 1 个：get_write_status
直调 update_record  → {"code":-32602,"message":"Tool update_record not found"}
records             → 3 条，未变
```

**开闸后**（新实例 `gw_6e175c54`，端口先确认释放才启动）：

```text
BREWPHASE_REMOTE_WRITE_ENABLE=staging-explicit
BREWPHASE_DEPLOYMENT_KIND=staging-isolated
BREWPHASE_STAGING_BASE_URL=http://127.0.0.1:3001
```

实例 id 变化 = 确认跑的是本轮实例，不是遗留进程。

---

## 5. `tools/list`（最小 Grant）

```text
count 2
 - get_write_status   readOnly=true
 - update_record      readOnly=false
```

`create_record` / `create_tag` / `get_record` / `search_records` 均不出现；三个未授权工具直调都返回 **HTTP 403**（insufficient_scope），不是 404 也不是静默成功。

---

## 6. `update_record` Schema

Cloud 与 Desktop 逐字段一致（一致性测试通过）：

```text
record_id            uuid（必填）
expected_updated_at  integer（必填，epoch ms）
patch                object（必填，至少 1 个字段）
  ├ title       string ≤ 500    （空串=清空标题）
  ├ note        string ≤ 20000  （空串=清空正文）
  ├ url         string ≤ 2000   （旧链接元数据失效）
  └ tag_ids     uuid[] ≤ 20     （整体替换标签集）
```

- **不允许**修改：`carrier`、`media_path`、`preview_path`、`created_at`、`updated_at`、`id`、owner/user 相关字段；
- 身份字段 `grant_id` / `user_id` / `device_id` / `approved` / `confirm` / `auto_approve` **不在 schema 内**，MCP 入口剥离（§18）；
- `patch` 本身没有 `.strict()`，未知子键同样被剥离，随后 `refine` 要求至少剩 1 个字段——所以 `patch:{carrier:"link"}` 会得到 `INVALID_ARGUMENTS`，不会静默变成空补丁。

乐观锁语义（`record-service.ts:346-354`）：

```text
current.updatedAt !== expected_updated_at  →  STALE_RECORD
```

精确比较，没有容差窗口。

---

## 7. 测试 Record 基线（全部经 RecordService 建立，无 SQL 插入）

```text
records = 3
212712b6-8894-461d-90eb-c6fac55fbd1b  title=P2B2B333-UPDATE-TARGET  note=原始内容一  carrier=text
                                      created_at=1796907616003  updated_at=1796907616003
d7dc0429-ec97-4a76-9ac8-1c19d28d7f83  title=P2B2B333-STALE-TARGET   note=原始内容二  carrier=text
                                      created_at=1796907616006  updated_at=1796907616006
75785c80-f5b2-4420-bc58-d9af6e630edd  title=P2B2B333-BYSTANDER      note=旁观者，不应被修改
                                      created_at=1796907616007  updated_at=1796907616007
```

---

## 8. MCP 写请求（只调用一次）

```json
{
  "record_id": "212712b6-8894-461d-90eb-c6fac55fbd1b",
  "expected_updated_at": 1796907616003,
  "patch": { "title": "P2B2B333-REMOTE-UPDATE-TEST" }
}
```

响应：

```text
pending_approval  proposal_id=f9346f6e-fa61-40df-b1e9-ee16600bf092
expires_at=2026-12-10T13:02:36.557Z  executed=false  deduped=false
```

只改一个字段，没有任何身份/系统字段混入。

---

## 9. WSS 派发

```text
{"msg":"link_request_completed","deliveryId":"req_8f7d5c9fbb62","tool":"update_record","ok":true,"durationMs":4}
```

4ms，真实 WSS 回执，不是「日志里看到 enabled=true」那种间接证据。

---

## 10. Proposal 持久化

```text
proposal_id=f9346f6e…  tool_name=update_record  status=pending_approval
grant_id=6450a9ce-2e5d-4a79-b1fa-f2ffe1387ef3   ← 认证上下文的真实 Grant
client_id=p2b2b333-client-a
params_digest=3d039bb01fbd…
entity_id=null（尚未执行）
```

同一时刻业务表：

```text
records=3
212712b6…  title=P2B2B333-UPDATE-TARGET  updated_at=1796907616003   ← 完全未变
```

**提案建立 ≠ 写入成功**，这里是干净的零改动。

---

## 11. 第一次确认（真实 UI「允许写入」）

```text
卡片：记录 P2B2B333-UPDATE-TARGET · 212712b6… ｜标题 P2B2B333-UPDATE-TARGET → P2B2B333-REMOTE-UPDATE-TEST
点击后：标题「再确认一次」，按钮 [返回][确认写入]
```

数据库：

```text
records=3   title=P2B2B333-UPDATE-TARGET   updated_at=1796907616003
proposal=pending_approval
```

复核态**没有**调用 Update Application Service，字段与版本都没动。

---

## 12. 第二次确认（真实 UI「确认写入」）

```text
点击 → 卡片关闭
proposal: succeeded
```

守卫链在执行前重新验证：认证身份、Grant（`evaluateRemoteWriteGuard`）、TTL（`expiresAt > now`）、提案状态（条件 UPDATE 抢占 `approved`），然后才进 `updateForMcp` 的乐观锁与事务。这一轮没有为了测试去直调 Application Service，也没有改库里的提案状态。

---

## 13. SQLite 字段变化

| 字段 | 请求前 | 请求后 | 判定 |
|---|---|---|---|
| `id` | `212712b6…` | `212712b6…` | 未变（同一条记录） |
| `title` | `P2B2B333-UPDATE-TARGET` | `P2B2B333-REMOTE-UPDATE-TEST` | **按请求变更** |
| `note` | `原始内容一` | `原始内容一` | 保留 |
| `carrier` | `text` | `text` | 保留（不可改） |
| `created_at` | `1796907616003` | `1796907616003` | 未被重置 |
| `updated_at` | `1796907616003` | `1796907649339` | 正常推进（+33 336ms，含两步确认耗时） |
| `records` 总数 | 3 | 3 | 无重复记录 |

其他两条记录：`d7dc0429…`、`75785c80…` 的 `title`/`note`/`updated_at` 在本次更新中均未变化（`d7dc0429` 的后续变化来自 §15.B 的独立测试步骤，与本提案无关）。

三者一致性（原始请求 / 提案保存参数 / 最终 SQLite）：

```text
请求 patch       = { title: "P2B2B333-REMOTE-UPDATE-TEST" }
提案 params_digest = 3d039bb01fbd…（由该 patch 计算）
SQLite title     = "P2B2B333-REMOTE-UPDATE-TEST"
```

业务层没有对 title 做额外规范化（trim 只在 `create_tag` 上有；`update_record` 原样写入），实测与请求逐字符一致。

---

## 14. `get_write_status`

```text
status=succeeded
tool=update_record
entity_type=record   entity_id=212712b6-8894-461d-90eb-c6fac55fbd1b
finished_at=1796907649340
may_have_committed=true  retryable=false  replayable=true
（无 result_kind —— update_record 没有「新建/复用」概念，不伪造枚举）
```

响应里没有 `patch`、没有 `params_digest`、没有 Grant/Client 原文。

连续查询 3 次后：

```text
title=P2B2B333-REMOTE-UPDATE-TEST  note=原始内容一  updatedAt=1796907649339
records=3  proposals=1  status=succeeded
```

字段没再变、版本没再递增、没有触发第二次执行。

---

## 15. 乐观锁

### A. 正常版本（= §8–§12）

用 `updated_at=1796907616003` 建提案 → 期间无人改动 → 两步确认 → 成功。

### B. 陈旧版本

```text
1. R2 基线 updated_at = 1796907616006
2. 用该版本建提案 aa532e73…  patch={title:"P2B2B333-STALE-PROPOSAL"}  → pending
3. 确认前，用**正常 RecordService**（renderer IPC）把 R2 改成 "P2B2B333-STALE-AFTER"
   → updated_at=1796907661730（版本已被推进）
4. 两步确认
```

结果：

```text
UI   「这条记录已被修改，请让 AI 重新读取后再试。本次没有覆盖任何内容。」
DB   R2 title=P2B2B333-STALE-AFTER  updated_at=1796907661730  ← 旧提案没有覆盖新版本
proposal  status=failed  last_error_code=STALE_RECORD  entity_id=null
查询      status=failed  error_code=STALE_RECORD  failure_class=validation_failed
          may_have_committed=false  retryable=true
records=3（无部分更新、无新增）
```

版本冲突通过**真实服务写入**制造，没有直接 UPDATE `updated_at`。旧提案未写入任何字段，`STALE_RECORD` 是终态 `failed`（不可重放），AI 的下一步是重新读取后新建提案。

### C. Owner 不匹配

`records` 表没有 owner/user 列——本地库是单用户库，归属边界不在行级，而在**账号 ↔ 设备绑定**：

```text
Grant B（用户 84688c6e）调用 update_record 指向 R1
→ {"code":"DEVICE_OFFLINE","message":"no device is connected for account 84688c6e; …","retryable":true}
records 未变，proposals 未增（2 条，与调用前一致）
```

即：另一个用户的 Grant 连「把请求送到这台机器」都做不到，更谈不上修改。它也不会得到「这条记录是否存在」的差异信号——错误发生在设备路由层，不是记录层。

### D. 目标不存在

```text
record_id=00000000-0000-4000-8000-000000000000
→ {"code":"NOT_FOUND","message":"record 00000000-0000-4000-8000-000000000000 not found","retryable":false}
proposals 未增
```

`propose()` 在 `update_record` 上做了一次**只读存在性检查**（`remote-write-service.ts:341-347`），不存在就在建提案之前拒绝——所以不会产生一条「用户确认后才失败」的幽灵提案。这是一个正面发现，已写进本报告结论。

### E. 非法字段

见 §18。

---

## 16. 未知字段处理

一次调用里同时塞入顶层与 `patch` 内的非法字段：

```json
{
  "record_id": "212712b6-…",
  "expected_updated_at": 1796907649339,
  "patch": { "note": "未知字段验收", "carrier": "link", "media_path": "/tmp/evil", "preview_path": "/tmp/evil2" },
  "grant_id": "forged-grant", "user_id": "forged-user", "device_id": "forged-device",
  "approved": true, "confirm": true, "auto_approve": true, "version": 999, "created_at": 1
}
```

结果：

```text
E1  → pending  e94f5882-b163-4a29-b100-0baf9bb7a814  deduped:false
E2  → 同参数去掉全部伪造字段
    → pending  e94f5882-b163-4a29-b100-0baf9bb7a814  deduped:true
```

同一 `proposal_id` + `deduped:true` ⇒ 两次的 `params_digest` 完全相同 ⇒ 伪造字段既没进摘要，也没进 payload。

经过两步确认后（这是关键：让伪造字段真的走到业务层）：

```text
title       = P2B2B333-REMOTE-UPDATE-TEST   ← 未被 version/created_at 影响
note        = 未知字段验收                    ← 只有合法字段生效
carrier     = text                          ← 伪造 carrier:"link" 被剥离，未改成 link
media_path  = null                          ← 伪造 media_path 被剥离
proposal    = succeeded，entity_id=R1
records     = 3
```

伪造的 `grant_id` 没有改变归属：提案行仍是认证上下文里的 `6450a9ce…`。

---

## 17. 跨工具回归

| 项 | 结果 |
|---|---|
| `create_record` | 不出现；直调 **403**（无 `records:create`） |
| `create_tag` | 不出现；直调 **403**（无 `tags:create`） |
| `get_record` / 读工具 | 不出现；直调 **403**（无 `records:read`） |
| `get_write_status` | 正常，`readOnlyHint=true` |
| `update_record` | 正常，`readOnlyHint=false` |
| Proposal TTL | 未变（120s，`expires_at` 由 `createdAt+ttl`） |
| Grant 归属 | 所有提案 `grant_id`/`client_id` 与认证上下文一致 |
| Grant Revoke | 撤销 Grant B 后其调用 → **403**（invalid_token 语义）；Grant A 不受影响，旧提案仍可查 |
| Kill Switch | 见 §20 |
| 未知字段 | 见 §16（剥离，摘要不受影响） |
| 参数摘要 | 同参数 dedupe 命中（§16 E1/E2） |
| `result_kind` | `update_record` 提案为 `null`，状态查询不输出该字段——与 P2-B2B-4.2 一致 |
| Outcome Unknown | 本轮未触及；语义未改（`may_have_committed=true / retryable=false / verify_business_state`） |
| `readOnlyHint` | 两个工具一真一假，实测自 `tools/list` |

没有为了 `update_record` 改动其他工具的既有结果语义。

---

## 18. Kill Switch

```text
1. 先建一条 pending 提案（11215ba4…，patch title → P2B2B333-KILL-PENDING）
2. 关闸重启（新实例 gw_bc928664，启用 BREWPHASE_REMOTE_WRITE_KILL_SWITCH=1）
3. Desktop 日志：write_policy disabled: invalidated 1 pending proposal(s)
```

| 检查 | 结果 |
|---|---|
| 被失效提案 | `expired` + `invalidation_reason=remote_write_disabled` + `finished_at` |
| 业务数据 | `title` 仍是 `P2B2B333-REMOTE-UPDATE-TEST`，`updated_at=1796907695443` 未变；`records=3` |
| 新写请求 | `-32602 Tool update_record not found`（Gate 关闭后不注册） |
| 旧 succeeded 查询 | 正常返回 `succeeded` + `entity_id` |
| `tools/list` | 只剩 `get_write_status` |

关闸没有让状态查询失效，也没有让旧提案被误报为 pending。

---

## 19. 性能

Cloud 侧 `mcp_tool_call` 采样（本轮实例）：

```text
update_record   ok     11ms / 12ms / 7ms / 7ms / 5ms
update_record   error   0ms（Devices 路由层拒绝，未到 Desktop）/ 5ms
get_write_status ok     4–8ms
```

写请求本身不等待用户确认（提案立即返回），确认后的执行在本地事务内完成。

---

## 20. 清理结果

```text
网关 3001 closed      PG 54330 closed      CDP 9493 closed
本轮容器 brewphase-staging-db：已删除（running=0）
/tmp/bp333、/tmp/bp333-fixture：已删除
一次性 env /tmp/bp-staging/staging.env（600）：已删除
最终 SQLite：user_version=24，records=3，proposals=4，wal_checkpoint 干净
```

最终库内容（脱敏）：

```text
212712b6…  P2B2B333-REMOTE-UPDATE-TEST  原始内容一→未知字段验收   created 1796907616003 / updated 1796907695443
d7dc0429…  P2B2B333-STALE-AFTER         原始内容二                created 1796907616006 / updated 1796907661730
75785c80…  P2B2B333-BYSTANDER           旁观者，不应被修改        created/updated 1796907616007
proposals: 2 succeeded / 1 failed(STALE_RECORD) / 1 expired(remote_write_disabled)
```

**未触碰**历史遗留容器 `brewphase-cloud-test-pg2`（3 天前）与 `brewphase-cloud-pg`（5 天前），也未删除任何历史报告。

---

## 21. Production 隔离

```text
GET https://api.phase.commitbrew.com/health → 200
Production 配置 / Write 开关 / 部署：未触碰
```

---

## 22. FAIL / BLOCKED / NOT RUN

| 项 | 状态 | 说明 |
|---|---|---|
| 最小 Grant 下的完整写入 | PASS | 两步确认后 title 变更，其余字段保留 |
| 乐观锁 / 陈旧版本拒绝 | PASS | `STALE_RECORD`，旧提案未覆盖新版本 |
| Owner 隔离 | PASS（账号-设备层） | `records` 无 owner 列，归属在绑定层；另一用户 `DEVICE_OFFLINE` |
| 不存在目标 | PASS | 提案前 `NOT_FOUND`，无幽灵提案 |
| 未知字段 | PASS | 剥离；摘要一致；`carrier`/`media_path` 未被改写 |
| Kill Switch / Grant Revoke | PASS | 见 §17、§18 |
| **`update_record` 的 URL 分支** | **NOT RUN** | `patch.url` 只对 `carrier=link` 生效，且会触发元数据失效与重抓。本轮未建 link 记录，避免真实抓取外部网络污染隔离环境 |
| **`tag_ids` 整体替换** | **NOT RUN** | 最小 Grant 无 `tags:create`；测试标签需预置，属另一条链路 |
| **并发双确认** | **NOT RUN** | 需要两个同时到达的 confirm；单用户 UI 下无法自然产生，未做人造并发 |
| **DB 写失败回滚** | **NOT RUN** | 需构造 SQLITE_BUSY/磁盘错误，会污染隔离库 |

**没有 FAIL 项。** 四个 NOT RUN 都是「本轮范围外或需要污染性构造」，不影响本节验收标准。

---

## 23. 两个必须报告的发现

### 23.1 最小 Grant 下 AI 无法自取 `expected_updated_at`（可用性缺口）

`update_record` 要求 `expected_updated_at`，而它的描述写着「read from `get_record`」——但 `get_record` 需要 `records:read`，本阶段的最小 Grant 恰恰没有。

也就是说：**只授 `records:update` 的客户端，能改但读不到版本号，实际上无法构造一次合法调用。** 本次 E2E 的 `expected_updated_at` 是我作为测试方从 SQLite 基线读出来喂进去的（记录在 §7/§8），真实 AI 客户端拿不到。

按任务书要求，我**没有**为了让链路跑通去加 `records:read`。可选修法（留给后续决策，本轮不动）：

- A：文档明确 `update_record` 实际需要 `records:update + records:read`；
- B：`update_record` 支持「不带 `expected_updated_at` 时由服务端回填当前版本」（弱化乐观锁，不建议）；
- C：增加一个只返回 `updated_at` 的最小读能力（新 scope 或受限工具）。

### 23.2 失败后的提案卡片会留在待确认列表

确认被 `STALE_RECORD` 拒绝后，提案在库里已是 `failed`，但渲染层仍保留这张卡片（`剩余 01:16`，按钮可点），直到用户手动关闭。再点一次只会再失败一次，不会写入。

这是 UI 状态收尾不彻底，不是数据正确性问题；记录在此，本轮未改（属于产品代码改动，超出本阶段范围）。

---

## 结论

```text
P2-B2B-3.3B.3 UPDATE_RECORD LOCAL REMOTE WRITE VERIFIED

STAGING AUTH: PASS                     GRANT SCOPE: PASS
TOOL REGISTRATION: PASS                PROPOSAL PERSISTENCE: PASS
FIRST CONFIRMATION: PASS               SECOND CONFIRMATION: PASS
SQLITE UPDATE TRANSACTION: PASS        GET_WRITE_STATUS: PASS
FIELD PRESERVATION: VERIFIED           OWNER ISOLATION: VERIFIED
OPTIMISTIC LOCK: VERIFIED              STALE VERSION REJECTION: VERIFIED
NO DUPLICATE UPDATE: VERIFIED          CROSS-TOOL REGRESSION: PASS

STAGING WRITE GATE AFTER TEST: CLOSED
PRODUCTION WRITE: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

不 commit、不 push、不部署 Production。
