# Phase 4.1 — Staging Bring-up 报告

> 仓库：`banmu123/BrewPhase`｜工作分支：`ops/remote-mcp-phase-4-1-staging`
> 基础提交：`1118f05d706d2a561cf3699cc1ed9f613021d9a3`（Phase 4.0 审计）
> 报告日期：2026-12-07｜时区：Asia/Shanghai（GMT+8）
> 阶段性质：**部署前置门禁未通过 → 未执行任何真实部署**

---

## 0. 结论

**`BLOCKED — STAGING ENVIRONMENT NOT CONFIGURED`**

| 项 | 结果 |
|---|---|
| 阶段结论 | **BLOCKED**（不是 PASSED，也不是 FAILED） |
| 真实 Staging 是否部署 | **否**（未 SSH、未构建镜像、未迁移、未启动服务） |
| 仓库侧可执行检查 | 7 项 PASS（见 §4） |
| 未验证项 | 11 项（见 §4、§13） |
| 受阻项 | 4 项（真实配置解析 / 真实预检 / Migration / 服务启动） |
| 风险计数 | **P0 = 0｜P1 = 4｜P2 = 6｜P3 = 3** |

原因一句话：**仓库里没有任何可证明属于独立 Staging 的目标（VPS、域名、数据库、Secret），
按本阶段 §3.2 的规则，禁止部署、禁止迁移，只能完成仓库侧准备并如实标记 BLOCKED。**

---

## 1. Git 与审计基线

```
$ git fetch --prune origin          # 完成，无异常输出
$ git branch --show-current         # chore/remote-mcp-v1-audit（新建分支前）
$ git rev-parse HEAD                # 1118f05d706d2a561cf3699cc1ed9f613021d9a3
$ git rev-parse origin/chore/remote-mcp-v1-audit
                                    # 1118f05d706d2a561cf3699cc1ed9f613021d9a3
$ git status --short                #（空）
$ git branch -a --list "*4-1*" "*staging*"   #（无输出：本地与远程均不存在同名分支）
```

- 远程审计分支与指定 SHA **一致**；未 reset、未 force push、未改写历史。
- 新建分支：`git checkout -b ops/remote-mcp-phase-4-1-staging origin/chore/remote-mcp-v1-audit`
  —— 起点是**远程审计分支**，不是 `main` 或 `feature/remote-mcp`。
- 建分支后立即 `git branch --unset-upstream`：避免误把提交推到审计分支。
- 当前 HEAD（撰写本报告时）：`1118f05d`（本报告提交后为新的 docs 提交）。

工作区状态：干净（本阶段唯一新增为本报告）。

---

## 2. 阶段 0：部署目标识别与安全门禁

### 2.1 检索范围（以仓库为唯一依据）

| 检索对象 | 结果 |
|---|---|
| `cloud/deploy/.env.production` | **不存在**（仓库只有 `.env.production.example`） |
| `cloud/deploy/.env.staging` / `.env.*` | 不存在 |
| `cloud/deploy/README.md` 中的 staging 描述 | **零命中**（`grep -i staging` 无结果） |
| `Desktop/docs/REMOTE_MCP_DEPLOYMENT.md` 中的 staging 描述 | **零命中** |
| VPS 地址 / SSH 别名 / 主机清单 | 仓库内无任何记录 |
| Staging 专用 Provider 配置 | 无（模板只有 `GOOGLE_CLIENT_ID` 等空变量） |
| Staging 数据库 | 无（模板只有 `POSTGRES_*` 空值） |

### 2.2 模板里的 `BASE_URL` 不能当 Staging 用

`cloud/deploy/.env.production.example` 写的是 `https://api.phase.commitbrew.com`。
这是**生产形态的示例值**（模板注释明确：本文件只列变量名与生成方式，没有任何真实值）。
把它当 Staging 目标等于直接把测试流量打到生产域名，**明确禁止**。

### 2.3 门禁逐条判定

| # | 要求 | 判定 | 依据 |
|---|---|---|---|
| 1 | 目标服务器确实是 Staging | **NOT CONFIGURED** | 无主机地址、无 SSH 目标、无访问凭据 |
| 2 | 域名解析与 Staging 目标相符 | **NOT CONFIGURED** | 无 Staging 域名 |
| 3 | `BASE_URL` 与 `BREWPHASE_DOMAIN` 一致 | **BLOCKED** | 两者均无真实值，无法解析 |
| 4 | `DATABASE_URL` 指向 Staging 专用库 | **BLOCKED** | 无 Staging 数据库 |
| 5 | JWT / Pepper / MCP 密钥为独立测试凭据 | **NOT CONFIGURED** | 无任何 Staging Secret |
| 6 | Provider 使用 Staging 回调 | **NOT CONFIGURED** | 无 Staging Client，控制台未配置 |
| 7 | 无生产数据混入 | **PASS（静态）** | 仓库内无数据导出、无生产凭据、无生产数据库串 |

**门禁结论：第 1、2、5、6 项无法证明，按规则不得部署。**

### 2.4 因此未执行的动作（全部为零）

- 未 SSH 任何主机；未执行 `docker compose up`；未构建镜像；未跑 Migration；
- 未修改 DNS；未访问 Google/GitHub 控制台；未生成或替换任何 Secret；
- 未对任何域名执行 `dig` / `curl` / `openssl s_client`（避免把示例域名当目标探测）；
- 未执行 `docker compose down -v`，未删除任何卷（本机也没有这些卷）。

---

## 3. 环境信息

### 3.1 Staging 环境（本阶段应记录的对象）

| 项 | 值 |
|---|---|
| Staging 域名 | **NOT CONFIGURED** |
| Staging `BASE_URL` | **NOT CONFIGURED** |
| VPS 标识 / 公网 IP | **NOT CONFIGURED** |
| 操作系统 / 内核 | **NOT CONFIGURED** |
| Docker / Compose 版本（服务器） | **NOT CONFIGURED** |
| PostgreSQL 版本（服务器） | **NOT CONFIGURED**（模板要求 16） |
| Cloud 镜像 Tag / Digest | **NOT AVAILABLE**（未构建、无镜像仓库） |
| 部署时间 | **未部署** |

### 3.2 审计工作站（仅供复核命令，**不是** Staging 环境）

| 项 | 值 |
|---|---|
| OS | macOS 15.7.3（arm64） |
| Node / pnpm | v22.23.4 / 10.34.5 |
| Docker CLI / Compose | 29.7.2 / v5.3.1 |
| Docker daemon | **未运行**（`dial unix …/docker.sock: no such file`） |
| 因此受限的检查 | 镜像构建、运行用户、镜像内 devDependencies、Image ID/Digest |

---

## 4. 配置验证（逐项状态）

状态图例：**PASS** = 已实际执行并有输出；**FAIL** = 执行后不满足；**NOT VERIFIED** = 无法执行；
**BLOCKED** = 缺少前置条件（本阶段即 Staging 目标）。

| # | 检查项 | 状态 | 证据 / 说明 |
|---|---|---|---|
| 1 | Compose 模板结构（cloud/db 无宿主端口；仅 Caddy 80/443；postgres:16；无 `replicas`；internal 网络） | **PASS** | `docker compose -f cloud/deploy/compose.yaml config --no-interpolate` 解析成功（exit 0），字段抽取见 §4.1 |
| 2 | Compose 缺必填变量时 fail-closed | **PASS** | `--env-file .env.production.example … config` → exit 1，`BREWPHASE_DOMAIN must be set in .env.production` |
| 3 | Dockerfile 多阶段 / 非 root / 仅生产依赖（静态） | **PASS** | `cloud/Dockerfile`：`deps → build → prod-deps → runtime`、`USER node`、`COPY --from=prod-deps`；CI docker job 另有运行期断言 |
| 4 | 构建产物含迁移资产（本地 build） | **PASS** | `pnpm build` exit 0；`dist/index.js`、`dist/scripts/migrate.js`、`dist/scripts/preflight-remote-mcp.js`、`dist/db/migrations/meta/_journal.json` 均存在 |
| 5 | 预检拒绝缺失/不安全配置（负例） | **PASS（CI）** | `Cloud CI` docker job：`Preflight must fail on missing or unsafe configuration` 步骤 success |
| 6 | Secret 卫生（仓库内无 `.env.production` / 私钥 / Token） | **PASS** | `git ls-files` 仅 `.env.production.example` 与 `.env.example`；测试用自签证书属 fixture；`.gitignore` 覆盖 `dist/` 与 `.env.*` |
| 7 | 单副本配置（模板 + 启动断言） | **PASS（静态）** | compose 无 `deploy.replicas`；`GATEWAY_EXPECTED_REPLICAS=1`；`env.ts` 对 >1 抛错 |
| 8 | **真实** compose 配置解析（真实 env、真实路径） | **BLOCKED** | 无 `.env.production`；`config` 明确报 `env file …/.env.production not found` |
| 9 | **真实**生产预检（Staging 配置） | **BLOCKED** | 预检必须针对真实 env；无 env 可跑。用示例值跑出的结果不构成 Staging 证据 |
| 10 | Staging 数据库连接 / Migration | **BLOCKED** | 无数据库、无连接串；未执行任何 migration |
| 11 | 容器启动与状态（cloud/db/caddy） | **BLOCKED** | 无目标主机；未执行 `compose up` |
| 12 | 镜像 Tag / Image ID / Digest | **NOT VERIFIED** | 本机 daemon 未运行；无镜像仓库；CI 构建产物不落库 |
| 13 | DNS 解析 | **NOT VERIFIED** | 无 Staging 域名，未执行 `dig` |
| 14 | TLS 证书 / 主机名 / 有效期 / HTTP→HTTPS | **NOT VERIFIED** | 无域名可测 |
| 15 | `GET /health` | **NOT VERIFIED** | 无端点 |
| 16 | `GET /ready`（`ready` / `instance_id` / `connection_count`） | **NOT VERIFIED** | 无端点；P2-6 的公开字段问题仍未在真实环境复核 |
| 17 | `smoke-test.mjs`（health/ready/discovery/401/入口） | **NOT VERIFIED** | 无端点；脚本本身声明不含 WSS 真机验收 |
| 18 | 日志脱敏抽查（真实流量） | **NOT VERIFIED** | 无 Staging 日志；代码级证据见 §8 |
| 19 | 四个 Provider 回调已登记（Staging） | **NOT VERIFIED** | 未访问控制台；无 Staging Client |
| 20 | CIMD 对外声明（`client_id_metadata_document_supported`） | **NOT VERIFIED / 未修改** | 见 §5；本阶段按要求不改 Discovery |
| 21 | 真实 ChatGPT OAuth / 8 工具 | **NOT VERIFIED** | 明确不在本阶段范围（Phase 4.3） |
| 22 | 真实 Desktop WSS 9 项 | **NOT VERIFIED** | 明确不在本阶段范围（Phase 4.2） |

统计：**PASS 7｜FAIL 0｜NOT VERIFIED 11｜BLOCKED 4**（合计 22）。

### 4.1 Compose 结构抽取（`--no-interpolate` 的真实输出）

| 服务 | `ports`（发布到宿主） | image | `deploy` 键 |
|---|---|---|---|
| caddy | `80:80`、`443:443` | `caddy:2-alpine` | 无 |
| cloud | **无** | `brewphase-cloud:latest`（本地构建） | 无 |
| db | **无** | `postgres:16-alpine` | 无 |

`replicas:` 在整份渲染结果中出现 **0** 次；`internal: true` 存在（`data` 网络）。

> 注意：这是**模板级**结构校验，不等同于「真实 Staging 配置已通过」。
> 第 8 项（真实配置）仍为 BLOCKED。

---

## 5. CIMD 审计说明修正（不改代码）

Phase 4.0 发现文档与实现不一致，本阶段只做说明，**不修改 Discovery 元数据**：

1. **CIMD 抓取与 Registry 已接入授权流程**：`cloud/src/routes/mcp-oauth.ts` 通过
   `resolveClientForAuthorize()` 调用 `cimd-registry.ts`，对 URL 形态的 `client_id`
   执行抓取、缓存状态机与版本 CAS。
2. **实现 ≠ 对外声明**：服务端能处理 CIMD，不代表已经向客户端公开声明支持。
3. **AS Metadata 目前没有** `client_id_metadata_document_supported`（`discovery.ts`
   只列 issuer / 三个 endpoint / scopes / PKCE 等），且该文件头注释仍称「未实现 DCR/CIMD」，
   与当前实现不一致。
4. **是否声明该能力，需以真实 ChatGPT 客户端行为为准**：若客户端依赖元数据决策，
   缺少该字段可能让它回退到未实现的 DCR；若客户端直接使用 CIMD，则影响有限。
   该判断属 Phase 4.3，不在本阶段做。
5. **不能宣称 ChatGPT 已验证 CIMD**：截至本报告，无任何真实客户端证据。

---

## 6. Migration 记录

**未执行（BLOCKED）。**

| 项 | 值 |
|---|---|
| Migration 前版本 | 不适用（无数据库） |
| Migration 后版本 | 不适用 |
| 实际执行数量 | 0 |
| 执行结果 | 未执行 |
| 错误信息 | 无 |

未执行的原因不是脚本问题，而是没有 Staging 数据库。以下动作同样**未发生**：
镜像启动自动迁移、`docker compose down -v`、删除数据卷、手工改 Migration 历史。

> 本阶段即便完成 Migration，也**不等于** P1-3（备份恢复演练）关闭。

---

## 7. 网络与 TLS

**NOT VERIFIED。** 无 Staging 域名，未执行 `dig` / `curl` / `openssl s_client`。

明确没有做的事：没有把模板里的 `api.phase.commitbrew.com` 当作测试目标去探测；
没有通过 IP 猜测主机；没有对任何地址做 TLS 降级尝试。

---

## 8. Health / Ready

**NOT VERIFIED。** 无端点可请求，未获得任何状态码、`instance_id` 或 `connection_count`。

需在真实 Staging 上复核的点（部署后）：
- `/health` 200 且 `status: ok`；
- `/ready` 200 且 `status: ready`，`connection_count` 与真实连接数一致；
- 数据库停机时 `/ready` 返回 503（不是 200）；
- `/ready` 仍公开 `instance_id` / `connection_count`（P2-6，本阶段未改变）。

---

## 9. Smoke Test

**NOT VERIFIED。** 未运行 `cloud/deploy/smoke-test.mjs`（无端点）。

即使未来跑通，也必须区分三件事，不得互相替代：

| 层级 | 覆盖 | 本阶段状态 |
|---|---|---|
| HTTP Smoke Test | health / ready / discovery / PRM / 401 / 入口响应 | NOT VERIFIED |
| OAuth 实际授权 | 真实 Provider 回调 + Consent + PKCE + Token | NOT VERIFIED（Phase 4.3） |
| WSS 实际连接 | 真机 Upgrade / hello / 心跳 | NOT VERIFIED（Phase 4.2） |

---

## 10. 日志隐私

**NOT VERIFIED**（无 Staging 日志可抽查）。仓库侧证据（来自 Phase 4.0，未在本阶段重跑）：

- Cloud 请求日志只记 method / pathname / status / duration（`app.ts`）；
- `logger.ts` 的 `redact()` 按键名分段脱敏（token / code / secret / authorization /
  password / refresh / verifier / nonce / cookie）；
- 哨兵测试断言 token / arguments / 结果正文 / 完整 jti 不进日志
  （`cloud/tests/mcp-http/logging.test.ts`、`cloud/tests/logger.test.ts`）。

**仍未关闭的风险**：`redact()` 只看 key，不看字符串值；错误消息若携带 SQL / 路径 /
主机名会原样落日志（P2-3）。真实抽查必须等 Staging 起来后做，且不得把原始日志贴进报告。

---

## 11. 风险清单（P0–P3）

### P0

**0 项。** 本阶段未发现新的安全 / 数据访问 / 架构级阻断问题。

### P1（发布前必须关闭）

| # | 风险 | 证据 | 影响 Staging | 影响生产发布 | 关闭阶段 |
|---|---|---|---|---|---|
| P1-1 | 真实 WSS 9 项未验收（含 Origin 白名单修复后未复验） | 4.0 报告；`REMOTE_MCP_INDEX.md:1922,1990` | 是（无法证明主链路） | 是 | 4.2（需先解除本阶段 BLOCKED） |
| P1-2 | 真实 ChatGPT OAuth / 8 工具未验收 | `REMOTE_MCP_PROTOCOL_LIFECYCLE.md:585` | 是 | 是 | 4.3 |
| P1-3 | 备份 / 恢复未演练 | `deploy/README.md` §14/§16 有命令无记录 | 是（且本阶段无法执行） | 是 | 4.4 |
| **P1-4（新增）** | **Staging 环境未配置，Phase 4.1 整体受阻** | 本报告 §2：无 `.env.production`、无域名、无主机、无独立 Secret | **是（根因）** | 是（4.2–4.4 全部依赖它） | 运维提供目标后重跑 4.1 |

### P2（重要但可接受）

| # | 风险 | 变化 |
|---|---|---|
| P2-1 | AS 元数据未声明 CIMD；`discovery.ts` 注释与实现不一致 | **已在本报告 §5 说明**，代码未改；决策留待 4.3 |
| P2-2 | 单副本仅启动断言，无运行时分布式互斥 | 无变化；本阶段未验证扩容检测 |
| P2-3 | `redact()` 只按 key 脱敏，字符串值不扫描 | 无变化；需 Staging 日志抽查 |
| P2-4 | Desktop 无 per-commit CI 门禁 | 无变化 |
| P2-5 | 仅逻辑备份，无 PITR / WAL 归档 | 无变化 |
| P2-6 | `/ready` 公开 `instance_id` / `connection_count` | 无变化；本阶段未实测 |

### P3

| # | 风险 | 变化 |
|---|---|---|
| P3-1 | 四个 Provider 回调需手工登记，无漂移检测 | 无变化；Staging 登记仍 NOT VERIFIED |
| P3-2 | `smoke-test.mjs` 不覆盖 WSS | 无变化（脚本已声明） |
| P3-3 | `auth_events.detail` 为 jsonb，结构上允许写任意内容 | 无变化 |

---

## 12. 阶段结论

**`BLOCKED`**（标记：`BLOCKED — STAGING ENVIRONMENT NOT CONFIGURED`）。

- 不能标记 `STAGING BRING-UP PASSED`：真实环境一步都没跑。
- 不能标记 `PASSED WITH CONDITIONS`：连「已部署」这个前提都不成立。
- 不是 `FAILED`：没有执行失败，仓库侧检查 7 项全部通过；这是**前置条件缺失**。

### 解除阻断所需的具体条件（缺一不可）

1. 一台**独立于生产**的 Staging VPS（主机名 / 公网 IP / SSH 访问方式）。
2. 一个 **Staging 专用域名**及可用的 DNS 解析（A/AAAA 指向该 VPS）。
3. `cloud/deploy/.env.production`：`BASE_URL` / `BREWPHASE_DOMAIN` 指向该 Staging 域名，
   `NODE_ENV=production`，`GATEWAY_EXPECTED_REPLICAS=1`。
4. 独立生成的 `JWT_SIGNING_KEY` / `SESSION_TOKEN_PEPPER` / `MCP_BROWSER_SESSION_KEY`
   （后两者不得与 JWT 密钥相同），以及 16+ 字符、URL 安全的 `POSTGRES_PASSWORD`。
5. **Staging 专用** Google / GitHub OAuth Client，并登记四条回调：
   `{BASE_URL}/oauth/callback/{google|github}`、`{BASE_URL}/mcp/oauth/callback/{google|github}`。
6. 明确声明「该环境不含生产数据、不复用生产 Secret」的确认。
7. 若已有 Staging 数据库：先做一次可读备份，再执行 Migration。

以上任一缺失，本阶段保持 BLOCKED；不得用本地模拟或 CI 结果替代。

---

## 13. 未验证项与下一阶段建议

### 13.1 仍未验证（汇总）

DNS、TLS、`/health`、`/ready`、smoke、真实日志抽查、Provider 回调登记、
CIMD 对外声明、真实 ChatGPT 授权、真实 Desktop WSS、备份恢复、生产部署本身。

### 13.2 建议顺序

| 步骤 | 内容 | 出口 |
|---|---|---|
| 4.1-R | 运维提供 §12 的 7 项条件 → 重跑本阶段 | 真实 compose / preflight / migration / health / ready / smoke 全部有输出 |
| 4.2 | WSS 真机 9 项 + Host/Origin 负例 | P1-1 关闭 |
| 4.3 | 真实 ChatGPT 授权 + 8 工具 + 撤销/续期 | P1-2 关闭；决定 P2-1 |
| 4.4 | 备份 → 恢复 → 校验 | P1-3 关闭 |
| 4.5 | 复审 4.0 清单 | 无 P1 → GO |

### 13.3 本阶段明确未做的事

未合并 main；未发版；未开放真实用户；未做真实 OAuth / WSS 验收；未关闭 P1-1/2/3；
未改 Discovery 的 CIMD 声明；未改工具权限、Session/Grant/Token 生命周期、Kill Switch；
未重构任何模块；未提交任何 Secret。

---

## 附录 A：本阶段实际执行的命令与结果（可复核）

```bash
git fetch --prune origin                                   # 无异常
git rev-parse HEAD                                         # 1118f05d…
git rev-parse origin/chore/remote-mcp-v1-audit              # 1118f05d…
git status --short                                          # 空
git branch -a --list "*4-1*" "*staging*"                    # 空
git checkout -b ops/remote-mcp-phase-4-1-staging \
  origin/chore/remote-mcp-v1-audit                          # 成功
git branch --unset-upstream                                 # 成功

docker compose --env-file cloud/deploy/.env.production.example \
  -f cloud/deploy/compose.yaml config --quiet               # exit 1（BREWPHASE_DOMAIN 缺失）

docker compose -f cloud/deploy/compose.yaml config --no-interpolate   # exit 0
  # 结构化结果：caddy 80/443；cloud/db 无 ports；db=postgres:16-alpine；replicas 0 次

cd cloud && pnpm build                                      # exit 0
ls dist/index.js dist/scripts/migrate.js \
   dist/scripts/preflight-remote-mcp.js \
   dist/db/migrations/meta/_journal.json                    # 4/4 存在
```

**未执行**：`ssh`、`docker compose up`、`docker build`、`pnpm db:migrate`、`dig`、`curl`、
`openssl s_client`、任何 Provider 控制台操作、任何生产端点请求。

## 附录 B：证据分级声明

- 本报告所有 `PASS` 均来自**本机实际执行**（§附录 A）或**已核实的 CI step 结果**，
  且均标注了作用域（模板级 / 本地构建级 / CI 级）。
- 本报告没有把 CI 通过写成 Staging 部署成功，没有把模板校验写成真实配置通过，
  没有伪造任何域名、IP、证书、状态码或迁移记录。
