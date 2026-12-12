# BrewPhase Remote MCP — P2-B2B-3.3A Staging 基础设施与隔离验证

- 分支：`audit/remote-mcp-write-idempotency`
- HEAD：`396a8817`（未 commit / 未 push）
- 工作区：`/tmp/bp-audit`
- 日期：2026-12-10 17:45–18:05（GMT+8）

```text
P2-B2B-3.3A PARTIAL / BLOCKED

STAGING WRITE GATE: CLOSED
STAGING READ-ONLY MCP: PROTOCOL VERIFIED（数据路径待 Desktop 配对）
PRODUCTION WRITE PERMISSION: CLOSED
PRODUCTION CONFIGURATION: UNCHANGED
```

> 判定依据：**公网 Staging（独立子域 + HTTPS + 独立 OAuth App）在本机无法创建**——没有 DNS 服务商凭据、没有目标主机 SSH 通道、没有云厂商 CLI 登录态。因此本阶段按任务书要求标 `PARTIAL / BLOCKED`，同时把**能在本机真实做成的部分**做到底：不可变镜像、独立 PostgreSQL、独立密钥/身份链、写 Gate 关闭的只读 MCP 连通性，全部有实测证据。

---

## 1. 基础设施现状盘点

### 1.1 生产架构（读代码 + 只读探测）

| 项 | 实际值 | 证据 |
|---|---|---|
| 部署形态 | 单 VPS + Docker Compose（Caddy → cloud:3000 → db:5432） | `cloud/deploy/compose.yaml:1-23` |
| 对外端口 | 只有 Caddy 的 80/443；cloud 与 db 不发布端口 | `compose.yaml:31-33,82-83,117` |
| 副本数 | 固定 1（WSS 路由表在进程内） | `compose.yaml:72-75`、`GATEWAY_EXPECTED_REPLICAS=1` |
| 数据库 | PostgreSQL 16（`postgres:16-alpine`，命名卷 `pgdata`） | `compose.yaml:99-117` |
| 迁移 | 显式步骤 `node dist/scripts/migrate.js`，不随容器启动自动跑 | `Dockerfile` 头注释、`package.json` `db:migrate:prod` |
| TLS | Caddy 自动 ACME（http-01），`strict_sni_host on` | `cloud/deploy/Caddyfile:8-13,81` |
| 生产域名 | `api.phase.commitbrew.com` → `188.239.18.35`（A 记录，无 AAAA） | `dig +short A` |
| 生产健康 | `/health` 200、`/ready` 200 | `curl`（只读） |
| Staging 子域 | **不存在**（`staging-api.phase.commitbrew.com` 无 A/AAAA） | `dig`（空结果） |
| 本机部署能力 | Docker 可用；**无** aws/gcloud/doctl/flyctl/railway/vercel/wrangler/heroku；**无** `~/.ssh/config` 主机别名 | `command -v` 逐个探测、`grep '^Host' ~/.ssh/config` |

### 1.2 资源盘点表

| 资源 | Production | 当前 Staging | 证据 |
|---|---|---|---|
| Cloud API | `https://api.phase.commitbrew.com`（200） | **无公网端点**；本机 `http://127.0.0.1:3001` 隔离实例 | DNS + `/health` 探测；本机启动日志 `env=staging` |
| PostgreSQL | 生产 VPS 上的 `brewphase-db` 容器（`brewphase_cloud`） | 本机独立容器 `brewphase-staging-db`，库 `brewphase_staging`、用户 `bp_staging` | 库内 `current_database()/current_user/addr` 实测 |
| OAuth Client | Google + GitHub 各一个（生产回调 4 条） | 仅占位值（`staging-placeholder-*`），**未注册真实 OAuth App** | 环境变量键存在、值非真实；无控制台通道 |
| WSS | 同域 `/device-link`（Caddy 透传 Upgrade） | 本机 `ws://127.0.0.1:3001/device-link`，独立 Device 空间（空库） | `compose.yaml`/`server_listening.allowedHosts` |
| MCP Endpoint | `https://api.phase.commitbrew.com/mcp` | `http://127.0.0.1:3001/mcp` | protected-resource metadata 实测 |
| Device | 生产设备（真实用户 Mac） | 未配对（本阶段不建真实 Device） | 见 §8 |
| User | 生产用户体系 | 冒烟专用临时用户（用后即删） | `users` 插入/删除记录 |
| Grant | 生产授权 | 冒烟专用只读 Grant（用后即删） | `mcp_grants` 插入/删除记录 |
| Logs | VPS 上容器 stdout（Caddy 刻意不开 access log） | `/tmp/bp-staging/cloud.log`（本机独立） | `Caddyfile:16-27`；本机日志文件 |
| Secrets | VPS `.env.production`（仓库内只有 `.example`） | `/tmp/bp-staging/staging.env`（600，**验证后已删除**） | 文件存在性 + 权限位 |

**BLOCKED 项**：公网 Staging Endpoint / DNS / HTTPS 证书 / 真实 OAuth Client / 真实 WSS 公网可达性 / 生产侧日志平台。原因统一为「本机没有对应控制面凭据」，不是配置写错。

---

## 2. 实际资源清单（本阶段真实创建）

| 资源 | 标识 | 状态 | 处理 |
|---|---|---|---|
| 不可变镜像 | `brewphase-cloud:staging-396a8817`，digest `sha256:9ccafca4…0561`，280 MB | 已构建（`docker build` exit 0） | 保留在本机（可 `docker rmi` 删除，无持续费用） |
| Staging DB 容器 | `brewphase-staging-db`（`postgres:16-alpine`，16.16） | 已运行并完成迁移 | **已删除** |
| Staging Cloud 进程 | 本机 `:3001`，`env=staging` | 已运行并完成冒烟 | **已停止** |
| 一次性凭据文件 | `/tmp/bp-staging/staging.env`（600） | 已使用 | **已删除** |
| 冒烟脚本 | `/tmp/bp-staging/smoke.cjs` | 保留（本地临时文件，不入库） | 可复用/删除 |

未创建任何**付费**资源，未触碰任何生产资源。

---

## 3. Staging API Endpoint（本机隔离实例）

```text
[server_listening] port=3001 env=staging instanceId=gw_8992dba8
                   expectedReplicas=1 allowedHosts=["127.0.0.1:3001"]
```

- `BASE_URL=http://127.0.0.1:3001`（**不是**生产域名）→ JWT `iss`、OAuth metadata `issuer`、MCP resource 三者同源，均为本机地址；
- Host/Origin 白名单由 `BASE_URL` 推导，只接受 `127.0.0.1:3001`；
- 公网 Staging Endpoint：**BLOCKED**（§1.2）。

---

## 4. DNS 与 HTTPS

| 检查 | 结果 |
|---|---|
| `staging-api.phase.commitbrew.com` A/AAAA | 空（无记录） |
| 生产 DNS 是否被改动 | **没有**（本阶段只做 `dig` 查询，无任何写操作） |
| HTTPS 证书 | 本机实例为 HTTP（loopback），无证书；公网证书 BLOCKED |
| 需要的手动动作 | 在 DNS 服务商添加一条 A 记录指向目标主机，并在该主机 `docker compose -f deploy/compose.staging.yaml up -d`（该文件尚不存在，需在下一阶段按 §16 创建） |

---

## 5. PostgreSQL 版本、身份与隔离验证

```text
[staging] db identity: {"db":"brewphase_staging","usr":"bp_staging",
                        "addr":"172.17.0.2/32","port":5432}
version: PostgreSQL 16.16 on aarch64-unknown-linux-musl
```

| 断言 | 证据 |
|---|---|
| 库名独立 | `current_database() = brewphase_staging`（生产为 `brewphase_cloud`） |
| 用户独立 | `current_user = bp_staging`（一次性密码，仅本机容器） |
| 网络地址独立 | `inet_server_addr() = 172.17.0.2`（本机 Docker 桥接网段，不是生产 IP） |
| 端口独立 | 宿主 `127.0.0.1:54330` → 容器 5432 |
| 未导入生产数据 | 全新库，`users` 初始为 0 行；冒烟后删除自建身份，最终无业务行 |

`DATABASE_URL` 只指向 `127.0.0.1:54330`；**没有**读取生产连接串，也**没有**尝试连接生产库。

---

## 6. Migration 状态

| 项 | 结果 |
|---|---|
| 执行方式 | 与生产同一入口 `node dist/scripts/migrate.js`（`db:migrate:prod`） |
| 结果 | `[migrate] database migrations applied`，exit 0 |
| 迁移记录 | `drizzle.__drizzle_migrations` 共 **7** 条 |
| 表数量 | `public` 下 **13** 张 |
| 关键表 | `users`、`mcp_oauth_clients`、`mcp_devices`、`mcp_grants`、`mcp_sessions`、`mcp_auth_codes`、`mcp_auth_requests`、`mcp_refresh_tokens` 全部存在 |
| 注意 | Cloud 库里**没有** `records` 表——那是 Desktop 本地 SQLite，符合架构 |

---

## 7. OAuth Client 隔离

| 项 | 状态 |
|---|---|
| 独立 Client ID/Secret | 仅占位（`staging-placeholder-*`），未在 Google/GitHub 控制台注册 |
| 独立 Redirect URI | 会随 `BASE_URL` 生成为 `http://127.0.0.1:3001/mcp/oauth/callback/{google|github}`，但 Provider 侧未登记 |
| 独立 Issuer / Audience | `iss = http://127.0.0.1:3001`，MCP `aud = http://127.0.0.1:3001/mcp`（与生产不同字符串） |
| 是否复用生产 Secret | **没有**（占位值 + 一次性本地密钥） |
| 真实 OAuth 授权码流程 | **BLOCKED**：无 Provider 控制台权限，无法登记回调；用生产 Client 替代被任务书禁止 |

**影响**：本阶段无法验证"真实 OAuth code → token exchange"，只能用**本地签发**的 MCP token 验证资源服务器侧（签名/aud/scope/session/grant 五层校验）。这正是 §15 的下一阶段前置条件之一。

---

## 8. WSS Endpoint、Device 与 Grant 归属

| 项 | 状态 |
|---|---|
| WSS 端点 | `ws://127.0.0.1:3001/device-link`（与 HTTP 同端口，`${BASE_URL}` 推导） |
| Device 注册空间 | 独立库的 `mcp_devices`（空），未复用生产 Device |
| Staging Device | **未创建**（配对需要 Desktop UI 走完注册→确认→领取，属下一阶段 E2E） |
| 独立 Ed25519 密钥 | 未生成（同上） |
| Grant 归属 | 冒烟用临时 Grant：`user → client → grant(resource=http://127.0.0.1:3001/mcp, scopes=4 只读)`，用后删除 |
| 跨环境复用 | 未使用任何生产 Device Token / Grant |

---

## 9. write.v1 capability 验证

| 检查项 | 结论 | 证据 |
|---|---|---|
| Desktop 握手声明 `write.v1` | 是 | `Desktop/src/shared/contracts/remote.ts:135` `REMOTE_HELLO_CAPABILITIES = [... 'write.v1']` |
| 能力在签名覆盖范围内 | 是 | `cloud/src/link/schemas.ts:349-368` `helloSigningPayload` 含 `capabilities=…`（排序后逐项进入规范串） |
| Cloud 只认验签后的能力 | 是 | 握手顺序：`verifyHandshake`（验签）→ `admitDevice` → `registry.bind({capabilities: result.hello.capabilities})`（`link-server.ts:836-845`） |
| 缺失能力 → 拒绝写派发 | 是 | `dispatch-guard.ts:114-131` + 单测 `writeDispatchRefusal` 四例（`tests/mcp-http/write-gate.test.ts`） |
| 旧 Desktop（无该能力）→ 拒绝写派发 | 是 | 同上；且旧端根本收不到 `write_policy`（新帧被 `default` 分支忽略，`remote-service.ts:1184-1186`） |
| 伪造/未签名能力无效 | 是（结构性） | 能力在签名串内；改动任一字段 → 验签失败。篡改用例由既有握手测试覆盖 |
| 重连后重新校验 | 是 | 每次 `hello` 重新验签并重新 `bind`，连接信息随连接重建 |

---

## 10. write_policy revision（单调性）

| 项 | 实现 |
|---|---|
| 版本字段 | `policy_epoch`，取 Cloud **进程启动时刻**（`link-server.ts:386`） |
| 单调性依据 | 同一进程内恒定；重启必然产生更大值（除非系统时钟回拨） |
| 旧帧保护 | Desktop `writePolicy.known && frame.policy_epoch < state.epoch` → 忽略 + ack `applied:true, reason:"stale_ignored"`（`remote-service.ts:1470-1475`） |
| 实测 | `remote-write-policy-link.test.ts`：先 `enabled:false @2000`，再投递 `enabled:true @1000` → 状态不回退、提案仍 `expired`、ack 记 `stale_ignored` |
| 时钟回拨风险 | 若重启后时钟早于上一进程，且 Desktop **未断线**（不可能：重启必断连），才会误判；断连时 `writePolicy` 已重置为 `unknown`（`remote-service.ts:986`），因此实际不可达。记 LOW 风险 |

结论：**有单调版本控制**，且旧帧不能恢复旧权限。

---

## 11. write_policy_ack 持久化语义

任务书 §6.3 要求的 7 条，逐条对照：

| # | 要求 | 实际 | 结论 |
|---|---|---|---|
| 1 | 消息来源已验证 | 帧只在已验签、已 bind 的 WSS 连接上接收（`onFrame` 仅对活跃连接分发） | 满足 |
| 2 | Grant/Device 身份正确 | 策略是**设备级**事实，不依赖 grant；连接已绑定 device | 满足（N/A for grant） |
| 3 | revision 合法且不旧 | 陈旧帧走 `stale_ignored` 分支 | 满足 |
| 4 | Desktop 完成 Proposal 条件失效 | `enabled:false` → 先 `invalidateAll('remote_write_disabled')`（同步 SQLite 条件更新，返回被改 id） | 满足 |
| 5 | SQLite 写入成功 | 失效在同一同步块内完成；异常会抛出，不会走到 ack | 满足 |
| 6 | 当前策略 revision **已持久化** | **未持久化**：`writePolicy` 只在内存，进程重启即 `unknown` | **设计差异**（见下） |
| 7 | 完成上述后才 ACK | 代码顺序：替换状态 → 失效提案 → `sendWritePolicyAck`（`remote-service.ts:1455-1490`） | 满足 |

### 关于第 6 条的显式说明（不掩饰）

策略**刻意不做磁盘持久化**，理由是安全性质并不依赖它：

- 断线或重启后策略回到 `known:false` → 确认写入一律 `AUTHORIZATION_UNAVAILABLE`（fail-closed）；
- 启动扫描 `recoverOnStartup` 会把所有 `pending_approval` / 无正文的 `approved` 转为 `expired`，重启后**不存在可确认的 Remote 提案**；
- 因此"持久化 revision"只会增加一个**可能过期**的信任源，反而弱化 fail-closed。

若下一阶段要求"离线也能确认"，则必须新增持久化 + 单调计数（那时本条应重新评估）。当前 ACK 的语义应理解为：**"本连接内策略已应用且相关提案已失效"**，不是"已落盘"。

### 场景恢复验证

| 场景 | 行为 | 证据 |
|---|---|---|
| ACK 丢失 | Cloud 只记 warning，不改变自身判定；Desktop 已 fail-closed | `link-server.ts:764-780` |
| ACK 重复 | 幂等（仅日志），不改变状态 | 同上 |
| WSS 断线 | 策略 → `unknown`，确认被拒 | `remote-write-policy-link.test.ts` |
| Desktop 重启 | 提案全失效 + 策略 unknown | `recoverOnStartup` + 参数化测试 |
| 消息乱序 | 同连接 TCP 有序；跨连接走 epoch 比较 | §10 |
| 旧版本 Desktop | 无 `write.v1` → 无写派发 → 无待确认提案 | §9 |
| 新版重连 | 重新握手 → 重新下发策略 | `write-policy.test.ts` 顺序断言 |

---

## 12. Staging 只读 MCP 冒烟

命令：`node /tmp/bp-staging/smoke.cjs`（真实 HTTP，打本机 Staging）。

```text
PASS  数据库身份是 staging 库（非生产库名/非生产端口）
PASS  staging token 已用 staging 密钥签出（不回显）
PASS  server/discover 握手成功（等价 initialize，接受 staging token）
PASS  tools/list 含全部 8 个只读工具            count=8
PASS  tools/list 不含三个写工具（写 Gate 关闭）
PASS  search_records / get_record / list_record_tags / list_beans
      / list_brews / list_tastings / list_canvases / get_canvas  （8/8 读路径可达）
PASS  直接调用 create_record 被拒（未开写 Gate）  status=403
PASS  生产 /mcp 拒绝 staging token                status=401
RESULT PASS (15/15)
```

**必须如实说明的两点**：

1. **握手方法**：该 SDK 版本（协议 `2026-07-28`）用 `server/discover` 取代 legacy `initialize`；带 `initialize` 会被 `-32020 headers and body disagree` 拒绝。断言因此落在 `server/discover` 上。
2. **工具返回 `toolError=true`**：因为 Staging 还没有 Desktop 设备在线（`DEVICE_OFFLINE`）。这证明**鉴权与工具面正确**，但**没有**证明"数据来自 Staging 数据库"——后者需要 Desktop 配对，属下一阶段。因此标题写 `PROTOCOL VERIFIED`，不写 `DATA VERIFIED`。

---

## 13. Production 隔离证据

| # | 检查 | 结果 | 证据 |
|---|---|---|---|
| 1 | Staging API 不接受 Production Token | **NOT VERIFIED** | 生产 token 无法获得（也不应去取） |
| 2 | Production API 不接受 Staging Token | **PASS** | §12 最后一项，`status=401` |
| 3 | Staging PostgreSQL 连接目标独立 | **PASS** | 库名/用户/内网地址 `172.17.0.2:5432` 与生产 VPS 无关 |
| 4 | Production PostgreSQL 无 Staging 测试数据 | **PASS（结构性）** | Staging 数据从未离开本机容器；生产库全程未连接 |
| 5 | Staging OAuth Client 独立 | **部分** | 客户端记录在独立库；Provider 侧未注册（BLOCKED） |
| 6 | Staging WSS 不接受 Production Device | **NOT RUN** | 需要真实 Device 配对；生产 device token 未取用 |
| 7 | Production WSS 不接受 Staging Device | **NOT RUN** | Staging 无 Device |
| 8 | Staging Grant 不能路由到 Production Desktop | **结构性成立** | WSS 路由表在 Cloud 进程内，本机 Staging 只有 0 条连接 |
| 9 | Production Grant 不能路由到 Staging Desktop | **结构性成立** | 生产 Grant 从未进入本机 Staging 库 |
| 10 | Logs 不混合 | **PASS** | Staging 日志在 `/tmp/bp-staging/cloud.log`；生产在 VPS 容器 stdout |

---

## 14. 资源成本与清理

| 资源 | 类型 | 费用 | 清理 |
|---|---|---|---|
| 镜像 `brewphase-cloud:staging-396a8817` | 本机 Docker 层（280 MB） | 0（仅磁盘） | `docker rmi` |
| Staging PostgreSQL 容器 | 本机 Docker | 0 | **已删除** |
| Staging Cloud 进程 | 本机进程 | 0 | **已停止** |
| 一次性凭据文件 | 本机文件 | 0 | **已删除**（600，验证后立即清除） |
| DNS 子域 | 未创建 | 0 | 不适用 |
| OAuth Client | 未创建 | 0 | 不适用 |
| 公网主机 | 未创建 | 0 | 不适用 |

**未产生任何持续费用，未购买任何套餐。**

---

## 15. 未执行 / BLOCKED 清单

| 项 | 状态 | 阻断原因 / 前置条件 |
|---|---|---|
| 公网 Staging Endpoint（`staging-api.*`） | **BLOCKED** | 无 DNS 服务商凭据；`staging-api` 无记录 |
| 独立 HTTPS 证书 | **BLOCKED** | 依赖上一条（Caddy ACME 需要可解析域名 + 80/443） |
| 独立 OAuth App（Google/GitHub） | **BLOCKED** | 无 Provider 控制台权限；禁止复用生产 Client |
| 真实 OAuth code → token 交换 | **BLOCKED** | 同上 |
| 真实 WSS 握手 + Device 配对 | **NOT RUN** | 需要 Desktop 指向本机 Staging 走完注册/确认/领取；属下一阶段 |
| 只读工具**真实数据** | **NOT RUN** | 依赖 Device 在线（当前 `DEVICE_OFFLINE`） |
| Staging API 拒绝 Production Token | **NOT VERIFIED** | 不能获取生产 token |
| Staging 日志平台（集中式） | **BLOCKED** | 无公网主机 |
| Staging `compose.staging.yaml` | **未创建** | 需要目标主机的域名/证书/端口规划后才能写；本阶段只交付本机等价配置的证据 |

---

## 16. 下一阶段（3.3B）进入真实写入验收的条件

按依赖顺序，全部满足才可开始：

1. **DNS**：在现有 Zone 新增 `staging-api.phase.commitbrew.com` A 记录 → 目标主机公网 IP（不改生产记录）；
2. **主机**：同一台或新 VPS 上运行独立 `compose.staging.yaml`（Caddy + cloud + db，`NODE_ENV=staging`，独立 `.env.staging`，独立卷名，独立容器名，**不得**与生产 compose 共用 project name）；
3. **OAuth**：注册两个**独立** Staging App，登记 4 条回调（`/oauth/callback/*` 与 `/mcp/oauth/callback/*`），Secret 走主机 env 而非仓库；
4. **Gate**：保持 `BREWPHASE_REMOTE_WRITE_ENABLE` 未设置；先只在**只读**通过后，再按任务书单独授权开启 `staging-explicit` + `staging-isolated` + `NODE_ENV=staging` + `BREWPHASE_STAGING_BASE_URL` 四项；
5. **Desktop**：用 `BREWPHASE_CLOUD_BASE_URL=https://staging-api…` 启动隔离 userData，完成配对 → 产生 Staging Device/Grant；
6. **只读复验**：8 工具返回 Staging 真实数据（而不是 `DEVICE_OFFLINE`）；
7. **写验收**：才允许 `write.v1` 链路端到端 + 人工两步确认 + `write_policy` 关闭演练。

在此之前，任何"Staging E2E 通过"的表述都不成立。

---

## 17. 结论

- 本阶段**真实完成**：不可变镜像构建（含 digest）、独立 PostgreSQL + 完整迁移（7 条迁移 / 13 张表）、独立 Cloud 进程（`env=staging`、写 Gate 关闭）、独立身份链（user/client/grant/session，用后即删）、只读 MCP 协议连通性 15/15、跨环境 token 拒绝 401。
- 本阶段**无法完成**：公网 Staging 端点、独立 OAuth App、真实 Device 配对与数据读取——均因缺少控制面权限，已逐项标 BLOCKED/NOT RUN，并给出可执行的补齐步骤。
- 生产侧**零改动**：只做了 `dig` 与 `/health` 只读探测；未改 DNS、未改 OAuth、未连生产库、未部署、未写入任何生产数据。
