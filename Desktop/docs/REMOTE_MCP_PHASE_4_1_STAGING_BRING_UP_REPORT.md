# Phase 4.1 — Staging Bring-up 报告（R1 实机执行版）

> 仓库：`banmu123/BrewPhase`｜工作分支：`ops/remote-mcp-phase-4-1-staging`
> 基础提交：`1118f05d706d2a561cf3699cc1ed9f613021d9a3`（Phase 4.0 审计，即本阶段部署代码）
> 报告日期：2026-12-07｜时区：Asia/Shanghai（GMT+8）
> 版本说明：本报告的初版（提交 `8270895`）在仓库内找不到可证明的 Staging 目标，如实标记
> `BLOCKED`。**R1 轮**：由用户亲自指认既有联调服务器并授权上机，随后按
> `cloud/deploy/README.md` 完成了真实的备份 → 构建 → Preflight → Migration → 启动 →
> TLS/Health/Smoke → 日志抽查全流程。本版用实机结果替换初版的 BLOCKED/NOT VERIFIED 条目，
> 每项 PASS 均附实际执行证据；仍未执行的项目保持 NOT VERIFIED，不冒充成功。

---

## 0. 结论

**`STAGING BRING-UP PASSED WITH CONDITIONS`**

| 项 | 结果 |
|---|---|
| 阶段结论 | **PASSED WITH CONDITIONS**（部署与验证链路全部实测通过；遗留条件见 §12） |
| 真实 Staging 是否部署 | **是**（华为云 ECS 实机 SSH 执行，部署代码 = `1118f05` 精确检出） |
| 安全门禁 | **通过**（用户指认目标 + 实测无生产数据 + 配置/Preflight 全绿） |
| 仓库侧检查 | 7 项 PASS（初版已完成，本版复核一致） |
| 实机验证项 | 12 项 PASS（备份/构建/配置/Preflight/Migration/容器/DNS/TLS/HTTP/Health/Ready/Smoke） |
| Migration | **6 → 7**（应用 1 条：`0006` 设备公钥唯一约束） |
| Smoke Test | **19 passed / 0 failed**（HTTP 层） |
| 日志脱敏抽查 | PASS（唯一命中为公开 discovery 路径名，误报） |
| 仍未验证 | OAuth Provider 回调登记（控制台侧）、CIMD 对外声明决策、真实 ChatGPT OAuth、WSS 真机 9 项、备份**恢复**演练 |
| 风险计数 | **P0 = 0｜P1 = 3｜P2 = 6｜P3 = 3**（P1-4「Staging 未配置」已解除） |

---

## 1. Git 与审计基线

```
$ git fetch --prune origin          # 完成；远程审计分支 = 1118f05，与指定 SHA 一致
$ git rev-parse HEAD                # 1118f05d706d2a561cf3699cc1ed9f613021d9a3（本地与远程一致）
$ git status --short                # 干净（工作分支 ops/remote-mcp-phase-4-1-staging）
$ git checkout -b ops/remote-mcp-phase-4-1-staging origin/ops/remote-mcp-phase-4-1-staging
                                    # R1 轮：初版报告提交 8270895 已存在于远程，本地建
                                    # 跟踪分支继续工作，未覆盖、未 force push
```

- **服务器侧代码**：`git init` + `git fetch --depth 1 origin chore/remote-mcp-v1-audit` +
  `git checkout -B staging FETCH_HEAD` → 服务器 `/opt/brewphase-repo` 精确检出
  `1118f05`（`git log --oneline -1` 复核输出一致）。
- 部署镜像基于该检出构建，Image ID `57b8590a2fb4`；未改任何源码、未携带本地未提交文件
  （构建上下文 = repo 检出，`.env.production` 单独拷贝，属 gitignored 部署配置）。

---

## 2. 阶段 0：部署目标识别与安全门禁

### 2.1 目标指认（R1 轮，替代初版「无目标」状态）

- **目标**：华为云 ECS `hcss-ecs-11f8`（公网 `188.239.18.35`），即
  `api.phase.commitbrew.com` 的解析目标；**用户亲自确认**该机定位为
  Staging/联调环境，允许迁移/重启/清库，不存在需保留的生产数据。
- 反向 DNS：`ecs-188-239-18-35.compute.hwclouds-dns.com`（华为云）。
- 依据任务书 §3.2：目标由用户指认而非猜测；`BASE_URL`/域名/凭据归属全部实测核验。

### 2.2 门禁逐条判定（实机核验）

| # | 要求 | 判定 | 依据 |
|---|---|---|---|
| 1 | 目标服务器确实是 Staging | **PASS** | 用户指认 + 数据清点：`users=2`（联调账号）、`auth_sessions=3`、`mcp_devices=0`、`mcp_grants=0`、`mcp_oauth_clients=0`、`mcp_sessions=0`、`oauth_transactions=0` —— 无任何真实用户/授权数据 |
| 2 | 域名解析与目标相符 | **PASS** | `dig +short A api.phase.commitbrew.com` → `188.239.18.35` |
| 3 | `BASE_URL` 与 `BREWPHASE_DOMAIN` 一致 | **PASS** | `BASE_URL=https://api.phase.commitbrew.com`、`BREWPHASE_DOMAIN=api.phase.commitbrew.com`（https origin 的 host 与裸域名一致；Preflight 亦判定 identical） |
| 4 | `DATABASE_URL` 指向 Staging 专用库 | **PASS** | compose 拼接 `postgres://…@db:5432/brewphase_cloud`（内部网络，本机独立卷 `brewphase_pgdata`） |
| 5 | 三密钥为独立测试凭据 | **PASS** | 长度 JWT=64 / Pepper=44 / MCP=64，两两互异（只输出长度与布尔，不输出值）；`POSTGRES_PASSWORD` ≥16 且 URL-safe（Preflight 判定） |
| 6 | Provider 使用 Staging 回调 | **PASS（服务器侧）/ NOT VERIFIED（控制台侧）** | `GOOGLE_CLIENT_ID/SECRET`、`GITHUB_CLIENT_ID/SECRET` 均已配置；Provider 控制台回调登记无法从服务器验证（初版 Inspector OAuth 联调曾走通，见 §13） |
| 7 | 无生产数据混入 | **PASS** | 见 #1 数据清点；备份文件仅存服务器本地 `/opt/brewphase/backups/`，未上传 Git |

### 2.3 Secret 保护执行情况

- 全程未打印任何 `.env.production` 值；核对仅输出变量名、长度、布尔判定。
- 登录凭据使用临时文件（0600）+ askpass 机制传递，未进命令行/进程列表/报告/Git；
  任务收尾后已删除。
- 本报告不含任何 Token、密码、私钥、数据库口令。

---

## 3. 环境信息

### 3.1 Staging 环境（实机）

| 项 | 值 |
|---|---|
| Staging 域名 | `api.phase.commitbrew.com`（用户指认） |
| Staging `BASE_URL` | `https://api.phase.commitbrew.com` |
| VPS | 华为云 ECS `hcss-ecs-11f8`（公网 `188.239.18.35`） |
| 操作系统 | Ubuntu 24.04.4 LTS（内核 `6.8.0-136-generic`） |
| Docker / Compose | 29.10.0 / v5.7.2 |
| PostgreSQL | `postgres:16-alpine`（容器 healthy；数据卷 `brewphase_pgdata`） |
| 部署目录 | `/opt/brewphase-repo/cloud/deploy`（compose 项目名 `brewphase`，与旧栈一致） |
| Cloud 镜像 | `brewphase-cloud:latest` = `57b8590a2fb4`（2026-12-07 12:42 +0800 构建，源码 = `1118f05`；旧镜像 `66423bc8f7d3` 2026-11-22） |
| 部署时间 | 2026-12-07 12:43:10 +0800（`up -d`，容器 `Started`；StartedAt = 2026-12-07T04:43:30Z） |

### 3.2 审计工作站（执行证据来源，**不是** Staging 环境）

| 项 | 值 |
|---|---|
| OS | Windows 10/11（win32）+ Git Bash |
| SSH | OpenSSH 10.3 / paramiko 5.1.0（密码经临时文件 askpass 注入） |
| Node / pnpm | v22.x / 10.x（smoke-test.mjs 于工作站执行） |

---

## 4. 配置验证（逐项状态）

状态图例：**PASS** = 实机执行并有输出；**NOT VERIFIED** = 本阶段无法执行。

| # | 检查项 | 状态 | 证据 |
|---|---|---|---|
| 1 | Compose 结构（仅 Caddy 80/443；cloud/db 无宿主端口；postgres:16；无 replicas；internal 网络） | **PASS** | `docker compose config --no-interpolate`：published 仅 80/443，`replicas` 出现 0 次，`data` 网络 `internal: true`（初版结论，R1 复核一致） |
| 2 | 真实配置解析 | **PASS（R1）** | `docker compose --env-file .env.production config --quiet` → exit 0（`CONFIG_OK`） |
| 3 | Dockerfile 多阶段 / 非 root / 仅生产依赖 | **PASS** | `base→deps→build→prod-deps→runtime`、`USER node`、`COPY --from=prod-deps`（初版静态核验） |
| 4 | 迁移资产随镜像 | **PASS** | `dist/index.js`、`dist/scripts/migrate.js`、`dist/scripts/preflight-remote-mcp.js`、`dist/db/migrations/meta/_journal.json` 存在；实机 Preflight 由镜像内脚本执行成功 |
| 5 | 真实生产 Preflight | **PASS（R1）** | 新镜像 `run --rm --no-deps cloud node dist/scripts/preflight-remote-mcp.js` → 13 项全绿，`OK`（详见 §4.1） |
| 6 | Secret 卫生（仓库无真实凭据） | **PASS** | `git ls-files` 仅 example/测试 fixture；`.env.production` 权限 `600 root`；未入 Git |
| 7 | 单副本 | **PASS** | `GATEWAY_EXPECTED_REPLICAS=1`（env + Preflight 双确认）；`docker compose ps` 恒 3 容器（cloud/caddy/db 各 1） |
| 8 | Migration | **PASS（R1）** | 6 → 7，详见 §6 |
| 9 | 容器启动与状态 | **PASS（R1）** | 三容器 healthy；启动日志仅 `server_listening`（`env=production`、`allowedHosts=[api.phase.commitbrew.com]`），无 Migration/Secret 错误 |
| 10 | 镜像 Tag / Image ID | **PASS（R1）** | `brewphase-cloud:latest` = `57b8590a2fb4`（digest 未导出——无 registry，本地 tag） |
| 11 | DNS 解析 | **PASS（R1）** | `dig +short A` → `188.239.18.35` |
| 12 | TLS 证书 / 主机名 / 有效期 / HTTP→HTTPS | **PASS（R1）** | 见 §7 |
| 13 | `GET /health` | **PASS（R1）** | 200 `{"status":"ok","service":"brewphase-cloud",…}` |
| 14 | `GET /ready` | **PASS（R1）** | 200 `{"status":"ready","instance_id":"gw_bc2ccc57","connection_count":0}`；P2-6（公开字段）**仍在**，未修复，如实记录 |
| 15 | Smoke Test | **PASS（R1）** | 19/19，详见 §9 |
| 16 | 日志脱敏抽查 | **PASS（R1）** | 见 §10 |
| 17 | Provider 控制台回调登记 | **NOT VERIFIED** | 无法从服务器验证第三方控制台；间接证据：初版 Inspector OAuth 曾走通 authorize→consent→token |
| 18 | CIMD 对外声明 | **NOT VERIFIED / 未修改** | 见 §5；按要求不改 Discovery |
| 19 | 真实 ChatGPT OAuth / 8 工具 | **NOT VERIFIED** | 明确不在本阶段（Phase 4.3） |
| 20 | 真实 Desktop WSS 9 项 | **NOT VERIFIED** | 明确不在本阶段（Phase 4.2）；smoke 自带 NOTE 提醒 |

统计：**PASS 16｜FAIL 0｜NOT VERIFIED 4**。

### 4.1 实机 Preflight 输出（13 项，逐项摘录）

```
[preflight:remote-mcp] all checks passed:
  NODE_ENV                       = production
  BASE_URL                       = https origin (public host, default port, no path/query/fragment)
  BREWPHASE_DOMAIN               = bare hostname, identical to the hostname of BASE_URL
  DATABASE_URL                   = set (host=db, port=5432, user/password/db match POSTGRES_*)
  POSTGRES_PASSWORD              = set (>=16 chars, URL-safe, not a placeholder)
  JWT_SIGNING_KEY                = set (>=32 chars)
  SESSION_TOKEN_PEPPER           = set (>=16 chars)
  GOOGLE_CLIENT_ID / SECRET      = both set
  GITHUB_CLIENT_ID / SECRET      = both set
  MCP_BROWSER_SESSION_KEY        = set (>=32 bytes, distinct from JWT_SIGNING_KEY)
  GATEWAY_EXPECTED_REPLICAS      = 1
  MCP OAuth enablement           = enabled (/mcp, /.well-known/*, /mcp/oauth/* will be registered)
[preflight:remote-mcp] OK
```

---

## 5. CIMD 审计说明修正（不改代码）

Phase 4.0 发现文档与实现不一致，本阶段只做说明，**不修改 Discovery 元数据**：

1. **CIMD 抓取与 Registry 已接入授权流程**：`cloud/src/routes/mcp-oauth.ts:414` 通过
   `resolveClientForAuthorize()`（import 自 `mcp-oauth/cimd-registry.js`）对 URL 形态的
   `client_id` 执行抓取、缓存状态机与版本 CAS（R1 复核一致）。
2. **实现 ≠ 对外声明**：服务端能处理 CIMD，不代表已经向客户端公开声明支持。
3. **AS Metadata 没有** `client_id_metadata_document_supported`（`discovery.ts` 头注释
   仍称「为什么不声明 DCR / CIMD」，与当前实现不一致——Phase 4.0 已记录）；smoke 输出
   `registration_endpoint not declared (DCR未实现，一致)` 佐证现状。
4. **是否声明该能力，需以真实 ChatGPT 客户端行为为准**：若客户端依赖元数据决策，
   缺少该字段可能让它回退到未实现的 DCR；若客户端直接使用 CIMD，则影响有限。
   该判断属 Phase 4.3，不在本阶段做。
5. **不能宣称 ChatGPT 已验证 CIMD**：截至本报告，无任何真实客户端证据。

---

## 6. Migration 记录（R1 实机执行）

| 项 | 值 |
|---|---|
| Migration 前版本 | 6（`drizzle.__drizzle_migrations` 行数，实查） |
| Migration 后版本 | 7（实查） |
| 实际执行数量 | **1 条**（新增的 `0006`：`mcp_devices` 设备公钥唯一约束） |
| 执行命令 | `docker compose --env-file .env.production run --rm cloud node dist/scripts/migrate.js`（部署手册原命令） |
| 执行结果 | `[migrate] database migrations applied`，exit 0 |
| 错误信息 | 无（仅 `NOTICE 42P07 relation "__drizzle_migrations" already exists, skipping`——幂等建表的正常提示，非错误） |

- 未发生：镜像启动自动迁移（镜像内不自动执行）、`docker compose down -v`、删除数据卷、
  手工改 Migration 历史。
- **备份先行**：迁移前执行 `/opt/brewphase/backup.sh`（pg_dump → gzip → 自检 → 轮转），
  产出 `/opt/brewphase/backups/brewphase-20261207-124036.sql.gz (8.0K)`，gzip 完整性校验
  通过。备份只存服务器本地，未上传 Git。
- 本阶段完成了「升级前备份」，**不等于** P1-3（备份恢复演练）关闭——恢复侧仍未演练。

---

## 7. 网络与 TLS（R1 实测）

| 检查 | 结果 | 证据 |
|---|---|---|
| DNS 解析 | PASS | `dig +short A api.phase.commitbrew.com` → `188.239.18.35`（与 ECS 实机一致） |
| TLS 证书有效 | PASS | Let's Encrypt（`CN=YE2`），`subject=CN=api.phase.commitbrew.com` |
| 证书主机名匹配 | PASS | CN 与访问域名一致，curl/openssl 均无告警 |
| 证书有效期 | PASS | `notBefore=2026-11-22`，`notAfter=2027-02-20`（余量 >2 个月） |
| HTTP → HTTPS 跳转 | PASS | `curl -sI http://…/health` → `308 Permanent Redirect` + `Location: https://…` |
| HTTPS 无证书错误 | PASS | 工作站与服务器内 curl 均正常返回 |
| 端口暴露面 | PASS | 仅 Caddy 发布 80/443（compose 结构核验 + `docker compose ps`）；cloud/db 无宿主端口 |

未做：对 HTTP 明文当成功的情况不存在（所有功能验收均走 HTTPS）。

---

## 8. Health / Ready（R1 实测）

| 端点 | 结果 |
|---|---|
| `GET /health` | 200 `{"status":"ok","service":"brewphase-cloud","time":"…"}` |
| `GET /ready` | 200 `{"status":"ready","instance_id":"gw_bc2ccc57","connection_count":0}` |

- `instance_id` 从 `gw_65292940`（旧容器）变为 `gw_bc2ccc57`——确认流量已由新镜像容器承载。
- `connection_count=0` 符合当前实际（无设备在线；MCP 设备表 0 行）。
- **P2-6 保持原状**：`/ready` 仍公开 `instance_id` 与 `connection_count`——本阶段未修复，
  如实记录，不宣称已解决。
- 多副本说明：`GATEWAY_EXPECTED_REPLICAS=1`（启动断言 + Preflight 双确认），单容器运行；
  应用层仍无运行时分布式互斥，不能宣称可绝对阻止扩容（P2-2 不变）。

---

## 9. Smoke Test（R1 实测：19 passed / 0 failed）

命令（部署手册原样，于审计工作站执行，走真实公网 HTTPS → Caddy → cloud）：

```
BASE_URL=https://api.phase.commitbrew.com node deploy/smoke-test.mjs
```

| 分组 | 结果 |
|---|---|
| health / ready | PASS ×2（`/health` 200 ok；`/ready` ready + instance_id + connections=0） |
| Discovery | PASS ×12（PRM root：resource/authorization_servers/scopes/bearer_methods；PRM `/mcp` 变体一致；AS metadata：issuer、authorize/token/revoke endpoint、S256、`token_endpoint_auth_methods=[none]`、`registration_endpoint` 未声明） |
| 未授权请求 | PASS ×4（`POST /mcp` 401；`WWW-Authenticate: Bearer resource_metadata=…`；challenge 不带 scope；响应体无内部细节） |
| 入口点 | PASS ×1（`/mcp/oauth/login` 无 rid → 400） |

合计 **19 passed, 0 failed**（`SMOKE_RC=0`）。

严格区分（任务书 §七要求）：

| 层级 | 覆盖 | 本阶段状态 |
|---|---|---|
| HTTP Smoke Test | health/ready/discovery/401/入口 | **PASSED（19/19）** |
| OAuth 实际授权 | 真实 Provider 回调 + Consent + PKCE + Token | NOT VERIFIED（Phase 4.3） |
| WSS 实际连接 | 真机 Upgrade / hello / 心跳 | NOT VERIFIED（Phase 4.2；smoke 输出自带 NOTE） |

**不得把 HTTP Smoke Test 通过写成真实 ChatGPT OAuth 已通过或 WSS 已通过。**

---

## 10. 日志隐私（R1 实测抽查）

抽查范围：新容器启动以来的全部 stdout JSON 日志（14 行，HTTP 流量来自 smoke）。

| 检查 | 结果 |
|---|---|
| `http_request` 字段 | 只含 `ts/level/msg/method/path/status/durationMs`；**path 无 query string**（0 命中） |
| Authorization / Token / Secret 值 | 敏感模式扫描 1 命中 = `GET /.well-known/oauth-authorization-server` 路径名中的 "authorization" 子串——公开元数据端点，**误报，非泄漏** |
| warn / error 行 | 0 条 |
| 请求体 / 工具结果正文 | 无（smoke 请求均为公开端点） |

代码级背景（Phase 4.0 已确认，本阶段未改变）：`redact()` 按键名分段脱敏，字符串值
不自动扫描——错误消息携带 SQL/路径的风险（P2-3）仍未关闭，需带真实 OAuth 流量的
后续阶段持续抽查。本报告未复制任何敏感原文（也没有敏感原文可复制）。

---

## 11. 风险清单（P0–P3）

### P0

**0 项。**

### P1（发布前必须关闭）

| # | 风险 | 证据 | 影响 Staging | 影响生产发布 | 关闭阶段 |
|---|---|---|---|---|---|
| P1-1 | 真实 WSS 9 项未验收 | smoke NOTE；`REMOTE_MCP_INDEX.md:1922,1990` | 是 | 是 | 4.2（**Staging 现已可用**，具备执行条件） |
| P1-2 | 真实 ChatGPT OAuth / 8 工具未验收 | `REMOTE_MCP_PROTOCOL_LIFECYCLE.md:585` | 是 | 是 | 4.3 |
| P1-3 | 备份/恢复未演练（备份已做，恢复未做） | §6：升级前备份 PASS；恢复侧零记录 | 是 | 是 | 4.4 |

（初版新增的 **P1-4「Staging 环境未配置」已解除**——R1 轮实机完成全部部署验收。）

### P2（重要但可接受）

| # | 风险 | 变化 |
|---|---|---|
| P2-1 | AS 元数据未声明 CIMD；`discovery.ts` 注释与实现不一致 | 无变化；§5 说明，决策留待 4.3 |
| P2-2 | 单副本仅启动断言，无运行时分布式互斥 | 无变化（Preflight/实机均确认 replicas=1） |
| P2-3 | `redact()` 只按 key 脱敏，字符串值不扫描 | 无变化；本阶段抽查未发现实际泄漏 |
| P2-4 | Desktop 无 per-commit CI 门禁 | 无变化 |
| P2-5 | 仅逻辑备份，无 PITR / WAL 归档 | 无变化 |
| P2-6 | `/ready` 公开 `instance_id` / `connection_count` | **R1 实测确认仍在**（未修复，如实记录） |

### P3

| # | 风险 | 变化 |
|---|---|---|
| P3-1 | 四个 Provider 回调需手工登记，无漂移检测 | 控制台侧仍 NOT VERIFIED |
| P3-2 | `smoke-test.mjs` 不覆盖 WSS | 无变化（脚本已声明） |
| P3-3 | `auth_events.detail` 为 jsonb，结构上允许写任意内容 | 无变化 |

---

## 12. 阶段结论

**`STAGING BRING-UP PASSED WITH CONDITIONS`**

- 配置、Preflight（13 项）、Migration（6→7）、容器、DNS、TLS、HTTP/HTTPS、`/health`、
  `/ready`、Smoke（19/19）、日志抽查——**全部实机 PASS**，无 FAIL。
- 不是裸 `PASSED`，遗留三项条件（均为既定后续阶段，非本阶段缺陷）：
  1. Provider 控制台回调登记未实测（P3-1 / NOT VERIFIED）；
  2. P1-1（WSS 真机 9 项）与 P1-2（真实 ChatGPT OAuth）未验收——本阶段明确不做；
  3. P1-3 恢复演练未做（本阶段只完成了升级前备份这一半）。
- 没有因 Cloud CI 通过而宣称部署成功——每项 PASS 均来自实机执行输出（附录 A）。

### 解锁后续阶段的直接产出

- Staging 栈已运行 `1118f05` 代码（镜像 `57b8590a2fb4`），具备执行 Phase 4.2（WSS 真机）
  与 4.3（真实 OAuth）的全部环境条件；
- 升级前备份已生成且自检通过；
- 全部部署产物（镜像 ID、迁移版本、实例 ID）已记录，可追溯可回滚（旧镜像
  `66423bc8f7d3` 仍在服务器上，可快速切回）。

---

## 13. 未验证项与下一阶段建议

### 13.1 仍未验证（汇总）

OAuth Provider 控制台回调登记、CIMD 对外声明决策、真实 ChatGPT 授权 + 8 工具、
真实 Desktop WSS 9 项（Host/Origin/子协议/hello/心跳）、备份**恢复**演练、
生产部署本身。

### 13.2 建议顺序

| 步骤 | 内容 | 出口 |
|---|---|---|
| 4.2 | WSS 真机 9 项 + Host/Origin 负例（Staging 已就绪） | P1-1 关闭 |
| 4.3 | 真实 ChatGPT 授权 + 8 工具 + 撤销/续期 + CIMD 声明决策 | P1-2 关闭；决定 P2-1 |
| 4.4 | 备份 → **恢复** → 校验 | P1-3 关闭 |
| 4.5 | 复审 4.0 清单 | 无 P1 → GO |

### 13.3 本阶段明确未做的事

未合并 main；未发版；未开放真实用户；未做真实 OAuth / WSS 验收；未关闭 P1-1/2/3；
未改 Discovery 的 CIMD 声明；未改工具权限、Session/Grant/Token 生命周期、Kill Switch；
未重构任何模块；未提交任何 Secret；登录凭据临时文件已删除。

---

## 附录 A：R1 轮实际执行的命令与结果（可复核）

```bash
# —— 工作站 ——
git fetch --prune origin && git rev-parse HEAD      # 1118f05d…，与远程一致
git checkout -b ops/remote-mcp-phase-4-1-staging \
  origin/ops/remote-mcp-phase-4-1-staging           # 跟踪分支，含初版报告 8270895
dig +short A api.phase.commitbrew.com               # 188.239.18.35
curl -s https://api.phase.commitbrew.com/ready      # ready（部署前后均查）
BASE_URL=https://api.phase.commitbrew.com node deploy/smoke-test.mjs   # 19/19

# —— 服务器（SSH，凭据走临时文件 askpass）——
bash /opt/brewphase/backup.sh                       # backup ok: brewphase-20261207-124036.sql.gz (8.0K)
git init /opt/brewphase-repo && git remote add origin https://github.com/banmu123/BrewPhase
git fetch --depth 1 origin chore/remote-mcp-v1-audit && git checkout -B staging FETCH_HEAD
git log --oneline -1                                # 1118f05 docs(remote-mcp): add v1 release readiness audit
cp /opt/brewphase/cloud/deploy/.env.production /opt/brewphase-repo/cloud/deploy/
docker compose --env-file .env.production config --quiet                # CONFIG_OK
docker compose --env-file .env.production build cloud                   # BUILD_RC=0 → 57b8590a2fb4
docker compose --env-file .env.production run --rm --no-deps cloud \
  node dist/scripts/preflight-remote-mcp.js                              # 13 项全绿 OK
docker compose --env-file .env.production run --rm cloud \
  node dist/scripts/migrate.js                                           # applied, 6→7
docker compose --env-file .env.production up -d                          # Started；ps 全 healthy
docker logs brewphase-cloud                                              # server_listening env=production
diff /opt/brewphase/cloud/deploy/compose.yaml \
     /opt/brewphase-repo/cloud/deploy/compose.yaml                       # COMPOSE_IDENTICAL
```

**未执行**：`docker compose down -v`、删除数据卷、Provider 控制台操作、真实 OAuth 流程、
WSS 真机验收、生产部署、`git checkout` 到非 1118f05 的任何提交。

## 附录 B：证据分级声明

- 本报告所有 PASS 均来自 **R1 轮实机执行输出**或**初版已执行的仓库侧检查**（本版复核一致），
  每项标注了作用域（实机 / 模板级 / 工作站）。
- 没有把 CI 通过写成 Staging 部署成功，没有把模板校验写成真实配置通过；
  NOT VERIFIED 的 4 项如实保留，未伪造任何域名、IP、证书、状态码或迁移记录。
- 登录凭据仅存在于会话期临时文件（0600），未进命令行参数、进程列表、报告或 Git，
  收尾已删除。
