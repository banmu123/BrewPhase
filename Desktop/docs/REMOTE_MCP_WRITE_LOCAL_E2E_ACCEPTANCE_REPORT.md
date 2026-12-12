# BrewPhase Remote MCP — 远程写入本地端到端验收报告

> 2026-12-12 · 分支 `test`（合并后基线 `04faa565`）
>
> **结论：本地端到端 PASS；Staging 未上线写入能力。** 两者是不同的结论，下面分开写。

---

## 0. 一句话回答「写入功能有没有更新到服务器」

**没有。** 证据是 Staging 的 OAuth 元数据至今只声明 4 个只读 scope：

```
$ curl -sS https://api.phase.commitbrew.com/.well-known/oauth-authorization-server \
    | jq -r '.scopes_supported'
["records:read","tags:read","coffee:read","canvas:read"]
```

而本地起的新版 Cloud 声明 8 个（多出 `records:create` / `records:update` / `tags:create` / `proposals:read`）。
scope 是编译进二进制的常量，所以这一条足以证明 **Staging 跑的是写能力之前的构建**。

即使部署了新版本，写工具还需要**两个开关同时打开**（`write-gate.ts`）：

| 条件 | 值 |
|---|---|
| `NODE_ENV` | 必须精确等于 `staging` |
| `BREWPHASE_REMOTE_WRITE_ENABLE` | 必须精确等于 `staging-explicit` |
| `BREWPHASE_DEPLOYMENT_KIND` | 必须精确等于 `staging-isolated` |
| `BREWPHASE_STAGING_BASE_URL` | 必须与 `BASE_URL` 逐字符相等 |
| `BREWPHASE_REMOTE_WRITE_KILL_SWITCH` | 不能是 `1` |
| 数据库 `mcp_remote_write_control` | 必须是 `enabled` |

---

## 1. 那这次测了什么

既然 Staging 测不了写入，就在本地搭了**这条链路上第一次两端都是真实现**的环境：

| 一端 | 是什么 | 之前所有测试用的是什么 |
|---|---|---|
| Cloud | 真 `tsx src/index.ts` 进程，独立 Postgres，真迁移 | 内存 Hono app（`createHarness`）+ 模拟设备 |
| Desktop | 真 `createRemoteService`：真 better-sqlite3、真 Migration 25、真 device store、真 Ed25519 握手、真 ws 客户端 | `mock-gateway.ts` 模拟的 Cloud |

中间那条真实 WSS 从来没有被串接过——这正是 12-09 和 5.7 两次验收都要靠人工点 Claude 界面的原因。

```
Claude / curl
     │  MCP over HTTP（真 JWT、真 scope 校验、真 gate）
     ▼
真 Cloud 进程 127.0.0.1:3100 ──真 WSS──▶ 真 Desktop service
     │                                        │
     └── Postgres（grant/lease/session）       └── SQLite（records/tags/outbox）
```

### 被代劳的两步（其余全走生产代码）

1. **设备确认码**：真实流程由用户在浏览器输入 6 位码，种子脚本用同一个用户 token 调 `/confirm` 代劳；
2. **点「确认」按钮**：真实流程是用户在 Desktop 确认卡上点两下，脚本直接调 `confirmWriteWithLease()`——那正是按钮的处理函数。

---

## 2. 三个写工具的真实结果

每条都是「MCP HTTP 调用 → Cloud 校验 → WSS 转发 → Desktop 建提案 → 确认 → 写 SQLite」：

| 工具 | scope | MCP 返回 | 确认结果 | 落库验证 |
|---|---|---|---|---|
| `create_record` | `records:create` | `pending_approval` + proposal_id | `executed`（entityType=record） | `records` 表 +1，title/note 逐字相同 |
| `create_tag` | `tags:create` | `pending_approval` | `executed`（entityType=tag） | `record_tags` 表出现 `e2e-remote-tag` |
| `update_record` | `records:update` | `pending_approval` | `executed`（entityType=record） | `records.title` 变成「被 Claude 改过的标题」 |

`tools/list` 在本地新版 Cloud 上返回 **12 个**工具：

```
search_records  get_record  list_record_tags  list_beans  list_brews
list_tastings  list_canvases  get_canvas        ← 8 个只读
get_write_status                                 ← 状态查询（只读）
create_record  update_record  create_tag         ← 3 个写，readOnlyHint=false
```

---

## 3. Lease：Cloud 侧数据库的硬证据

`mcp_execution_leases`（多次运行的累计）：

| tool_name | status | result | 次数 |
|---|---|---|---|
| create_record | completed | executed | 19 |
| create_record | expired | — | 3 |
| create_tag | completed | executed | 7 |
| update_record | completed | executed | 3 |
| update_record | expired | — | 4 |

- `ttl_ms` 恒为 **8000**，`completed_at_ms - issued_at_ms` 实测 **21–27ms**；
- `expired` 的是早期没有「等 ACK」那一步的运行留下的：业务已提交、完成确认没赶上测试结束，属预期；
- 加上等待后，`update_record` 从「只有 issued」变成 `completed / executed`——这就是 ACK Outbox 存在的意义。

Cloud 日志同一时段：

```
link_established  device=8b1af549  grants=1  serviceable=true
mcp_tool_call     tool=create_record   status=ok
POST /device/leases                      200
POST /device/leases/<id>/complete        200
```

---

## 4. 三个真实发现

### 4.1 5.5A 门禁在真链路上是硬的

第一次跑，`enable()` 被拒：

```
lastError: "accept the remote write revocation disclosure before enabling remote access"
enabled: false
```

顺序必须是「先接受撤销知情 → 再开启远程访问」。这不是测试脚手架的约束，是生产代码里的门禁——脚本因此改成先 `acceptWriteContract()` 再 `enable()`，并把「未接受时确实被拒」变成一条断言。

### 4.2 下发给 Desktop 的 grant 只有 4 个只读 scope

Cloud 库里的 grant 有 8 个 scope，Desktop 收到的是：

```json
{"scopes":["records:read","tags:read","coffee:read","canvas:read"],"epoch":1}
```

这是**设计**，不是丢字段：`cloud/src/link/schemas.ts` 的 `REMOTE_SCOPES` 只有 4 个只读，`grant_ctx` 下发前过滤到该集合。**写权限只在 Cloud 侧判定**，设备拿到的是最小权限集。

影响：写请求准入必须由 Cloud 保证。本地实测 `create_record` 在 Desktop 侧照样被受理并建提案——所以如果 Cloud 侧 scope 校验有洞，Desktop 不会兜底。这是一条值得记住的边界。

### 4.3 `idempotency_key` 在 Remote 面不跨提案去重

同参数重放的结果：

```json
{"status":"pending_approval","proposal_id":"<新 id>","deduped":false,"executed":false}
```

再确认这个新提案，会**写第二条记录**（测试里固定成 `countRecords() === 2`）。

这是代码里声明过的取舍（`remote-write-service.ts` 文件头）：

> **不实现 L1**：`create_record` 的 `idempotency_key` 仍只是工具参数，没有写进 `mcp_idempotency`。真正的持久幂等靠本文件的 proposal 表。

也就是说：去重只发生在「仍在 pending 的重复提案」之间；已执行的提案不参与。实际的重复写入拦截点是「每次都要人在 Desktop 上确认」。

**这不是本轮引入的缺陷，但它是一个真实的能力边界**，写在这里而不是隐去。

---

## 5. 复现步骤

```bash
# 1. Postgres（任意实例），建库并迁移
docker exec <pg> psql -U brewphase -d postgres -c "CREATE DATABASE brewphase_e2e;"
cd cloud && DATABASE_URL=... tsx src/scripts/migrate.ts

# 2. 起 Cloud（写 gate 全开，仅本地）
NODE_ENV=staging PORT=3100 BASE_URL=http://127.0.0.1:3100 \
DATABASE_URL=... JWT_SIGNING_KEY=... SESSION_TOKEN_PEPPER=... MCP_BROWSER_SESSION_KEY=... \
BREWPHASE_REMOTE_WRITE_ENABLE=staging-explicit \
BREWPHASE_DEPLOYMENT_KIND=staging-isolated \
BREWPHASE_STAGING_BASE_URL=http://127.0.0.1:3100 \
tsx src/index.ts

# 3. 造设备 + grant + MCP token（走真实注册路由）
cd cloud && E2E_SEED_OUT=/tmp/bp-e2e/seed.json tsx scripts/e2e-seed.ts

# 4. 真 Desktop 连上去跑三个写工具
cd Desktop && npx vitest run tests/integration/e2e-live-write.test.ts
```

没有 `seed.json` 时第 4 步**自动跳过**（`describe.skipIf`），所以 `pnpm test` 在普通环境下不受影响。

---

## 6. 未覆盖与限制

| 项 | 状态 | 原因 |
|---|---|---|
| Staging 上的真实写入 | **未做** | 部署要 SSH 到 VPS + 开 gate；本轮未授权部署 |
| Claude UI 里的写入 | **未做** | 本地 Cloud 无公网地址，Claude 的服务器连不上 |
| 撤销后 token 失效 | 未做 | 同 5.7 报告，需要人类在授权页重新确认 |
| OAuth 同意页本身 | 未做 | 种子脚本直接插 grant，跳过浏览器授权 |
| 多设备并发写同一记录 | 未做 | 需要两台 Desktop |
| `abort` / 崩溃下的写入 | 未做 | 5.3D 的崩溃矩阵覆盖的是模拟链路，不是真 Cloud |

---

## 7. 修改文件

| 文件 | 性质 | 说明 |
|---|---|---|
| `cloud/scripts/e2e-seed.ts` | 新增（验收工具） | 走真实注册/确认/领取三条路由，再插 grant/session 并签 MCP token |
| `Desktop/tests/integration/e2e-live-write.test.ts` | 新增（验收用例） | 真 Cloud × 真 Desktop；无环境时 `skipIf` |
| `Desktop/docs/REMOTE_MCP_WRITE_LOCAL_E2E_ACCEPTANCE_REPORT.md` | 新增 | 本文件 |

产品代码**零改动**。上表两个脚本不进生产构建（Cloud 的 `tsconfig.build.json` 只 include `src/**`；Desktop 的 vitest 只在有种子文件时才跑该用例）。

---

## 8. 验证

| 项 | 命令 | 退出码 | 结果 |
|---|---|---|---|
| 端到端（有环境） | `vitest run tests/integration/e2e-live-write.test.ts` | 0 | 1 passed（三个写工具 + ACK 补发） |
| Desktop 全量（无环境） | `vitest run` | 0 | 2690 passed / 7 skipped（多出的 1 个 skip 即该用例） |
| Desktop Node TS | `tsc --noEmit -p tsconfig.node.json` | 0 | — |
| Cloud TS | `tsc --noEmit` | 0 | — |

以上均为**本地执行**，不是 CI。

---

## 9. Git

见提交后的 `git log`。分支 `test`，基线 `04faa565`。
