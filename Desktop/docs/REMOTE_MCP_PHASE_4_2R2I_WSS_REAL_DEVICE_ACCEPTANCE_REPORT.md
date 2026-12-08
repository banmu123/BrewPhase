# Phase 4.2-R2I — WSS 真机链路验收（P1-1）

> 性质：**真实环境验收**。未修改 Provider 配置、未请求 `/oauth/authorize`、未创建用户 / OAuth Transaction / Grant、未修改 JWT / Session / Provider Secret、未放宽 Host / Origin 白名单、未动 `strict_sni_host`、未改子协议要求、未关闭 TLS、未使用正式版数据 / Token / Keychain、未在报告中写入任何 Token / Secret / Authorization 头。
>
> 结论：**`BLOCKED`**。九项中 **2 项 PASS、0 项 FAIL、7 项 BLOCKED**；两个安全负例 **2/2 PASS**。阻断原因是唯一的、可复核的：**Staging 上不存在任何已配对设备，而设备注册必须先有用户 JWT，取得用户 JWT 的唯一路径是 OAuth 登录——本阶段明令禁止**。

---

## 1. Git

| 项 | 值 |
|---|---|
| 仓库 | `banmu123/BrewPhase` |
| 基线 SHA | `f7f7d3dc8dd5da4200645d60e136541736368250`（= R2H 远程 HEAD，已核对） |
| 基线分支 | `ops/remote-mcp-phase-4-2r2h-backup-restore-rehearsal` |
| 本阶段分支 | `ops/remote-mcp-phase-4-2r2i-wss-real-device-acceptance`（从上述 SHA 创建） |
| 产品代码 / 配置改动 | **无**（本轮只提交报告） |
| 合并 main / force push | **无** |

## 2. Staging 环境身份（只读预检）

| 项 | 实测 |
|---|---|
| 主机 | `hcss-ecs-11f8`，公网 `188.239.18.35` |
| Compose 项目 | `brewphase`（caddy / cloud / db 三容器，全部 healthy） |
| **cloud 副本数** | **1**（`docker ps` 计数 = 1，与 `GATEWAY_EXPECTED_REPLICAS=1` 一致） |
| 数据库 | PostgreSQL 16.16，库 `brewphase_cloud` |
| `BASE_URL` | `https://api.phase.commitbrew.com` |
| `BREWPHASE_DOMAIN` | `api.phase.commitbrew.com` |
| 二者一致性 | **一致** |
| `GATEWAY_ALLOWED_HOSTS` | 空 → 按 `env.ts:466-475` 从 `BASE_URL` 推导，实际允许主机 = `api.phase.commitbrew.com` |
| `CORS_ORIGINS` | 空 → 未配置额外来源（WSS 的 Origin 白名单另由 `originAllowed` 判定） |
| Secret 存在性（不记值） | `JWT_SIGNING_KEY` len=64 / `SESSION_TOKEN_PEPPER` len=44 / `GOOGLE_CLIENT_SECRET` len=35 / `GITHUB_CLIENT_SECRET` len=40 / `MCP_BROWSER_SESSION_KEY` len=64 —— 全部非空 |
| Caddy | `strict_sni_host on`（`Caddyfile:81`） |
| `/health` | 200 `{"status":"ok","service":"brewphase-cloud"}` |
| `/ready` | 200 `{"status":"ready","instance_id":"gw_bc2ccc57","connection_count":0}` |

## 3. Desktop 构建身份（真实主程序，非探针）

| 项 | 实测 |
|---|---|
| App | `BrewPhase Staging R2D.app`（R2D 阶段构建，三项 SHA256 未变） |
| `appName`（运行时） | `BrewPhase Staging R2D` |
| Bundle ID | `com.brewphase.desktop.staging-r2d` |
| Team ID | `TGA82PM3DZ` |
| Electron | 45.2.3 |
| 签名 | `codesign --verify --deep --strict` 通过（R2G 已复核，本轮未变） |
| 启动方式 | 临时包装 App + `open -n`（launchd / Aqua 会话；R2F 方案） |
| userData | `~/Library/Application Support/BrewPhase-staging-4.2r2d`（**非**正式版目录） |
| 启动日志 | `[boot] main module loaded (userData=…staging-4.2r2d, packaged=true)` |
| Remote Access UI | **可用**：AI 连接 → 远程访问面板正常渲染 |
| 面板实际状态 | 连接状态 **未连接** / 设备 **尚未配对** / 绑定用户 **未绑定** / 可服务 **否（开关已关闭）** / 重连次数 0 |
| `account/` 目录 | **不存在**（没有登录态） |
| 是否使用正式版数据 | **否**（正式版 `brewphase.db` SHA256 全程未变） |

## 4. DNS 与 TLS 证据

| 项 | 实测 | 判定 |
|---|---|---|
| A 记录 | `api.phase.commitbrew.com → 188.239.18.35`，查询时刻 `2026-12-08T11:47:07Z` | 与 Staging 主机公网地址一致 |
| AAAA 记录 | 无 | 无非预期 IPv6 指向 |
| TLS 握手 | `openssl s_client -servername api.phase.commitbrew.com` 成功 | PASS |
| 证书主体 | `CN=api.phase.commitbrew.com` | — |
| 签发者 | `C=US, O=Let's Encrypt, CN=YE2` | — |
| 有效期 | `notBefore=Nov 22 11:44:33 2026 GMT` / `notAfter=Feb 20 11:44:32 2027 GMT`（查询时剩余 73 天） | 正常 |
| SAN | `DNS:api.phase.commitbrew.com`（仅此一条） | 主机名精确匹配 |

## 5. WSS 九项验收矩阵

| # | 项目 | 判定 | 实际证据 |
|---|---|---|---|
| 1 | DNS | **PASS** | 见 §4 |
| 2 | HTTPS / TLS | **PASS** | 见 §4（openssl 握手 + 证书链 + SAN + 有效期） |
| 3 | WebSocket Upgrade（真实 Desktop） | **BLOCKED** | 面板显示「尚未配对」，无从发起 Upgrade；`link_established` 在该容器生命周期内计数 = **0** |
| 4 | 子协议协商 | **BLOCKED** | 服务端要求固定：缺子协议 → `400 subprotocol_required`；带正确子协议 → 101 且 `Sec-WebSocket-Protocol: brewphase.remote.v1` 回显。**但这不是真实 Desktop 的协商**，故不判 PASS |
| 5 | 真实握手 / Ed25519 hello | **BLOCKED** | 无设备 token，无法进入 hello 阶段；生命周期内 `link_established` = 0 |
| 6 | 心跳（≥3 周期 / 60 s） | **BLOCKED** | 无长连接可观察 |
| 7 | Ready `connection_count` 0 → 1 | **BLOCKED**（0 侧成立） | 连接前 0；Desktop 启动但未配对时仍 0；**1 侧无法制造** |
| 8 | Cloud 重启 + Desktop 自动重连 | **BLOCKED**（重启半程已测） | 重启成功、恢复 **4.78 s**、`instance_id` 由 `gw_bc2ccc57` 轮换为 `gw_38236528`；**自动重连无法观察**（无客户端） |
| 9 | 重启后路由表 | **BLOCKED**（空表侧已测） | 重启后 `connection_count=0`、`link_established=0`、新 `instance_id`；**旧 connectionId 的清理无法验证**（从未有过连接） |

小计：**PASS 2 / FAIL 0 / BLOCKED 7**。

## 6. 两个安全负例

### 负例 A：Host / TLS SNI 不匹配

| 构造 | 结果 | 判定 |
|---|---|---|
| **未知 SNI**（`-servername wrong.example.com` 连 `188.239.18.35:443`） | TLS 层直接断开：`tlsv1 alert internal error (alert 80)`，`no peer certificate available` | **PASS**（边缘拒绝，Cloud 未收到任何请求） |
| **SNI 正确 + HTTP Host 伪造**（`--resolve api.phase.commitbrew.com` + `Host: evil.example.com`） | **HTTP 421 Misdirected Request**，响应体为空 | **PASS**（Caddy `strict_sni_host` 生效） |

两者都发生在**边缘层**，Cloud 侧没有对应的 `host_not_allowed` 记录——这与任务书要求的区分一致：**421 属 Caddy，403 `host_not_allowed` 才属 Cloud**。本轮观测到的是前者。

### 负例 B：不受信任的 Origin

| 项 | 结果 |
|---|---|
| 请求 | `GET /device-link` + `Upgrade: websocket` + `Sec-WebSocket-Version: 13` + `Sec-WebSocket-Protocol: brewphase.remote.v1` + `Origin: https://evil.example.com` + `Authorization: Bearer bp_dev_000…`（**占位 token**） |
| 响应 | **403**，`{"error":"origin_not_allowed"}` |
| Cloud 日志 | `link_upgrade_rejected`，`stage="origin"` |
| 是否建立 WebSocket | **否** |
| 是否改变设备 / 授权状态 | **否**（`mcp_devices=0`、`mcp_grants=0` 前后一致） |
| 判定 | **PASS** |

### 6.1 Upgrade 阶段关卡实测（佐证，非独立验收项）

按 `link-server.ts` 的预检顺序 `lifecycle → path → query → host → origin → subprotocol → token`，逐级实测：

| 构造 | 响应 | 说明 |
|---|---|---|
| 缺 `Sec-WebSocket-Protocol` | `400 subprotocol_required` | stage=subprotocol |
| 子协议正确、`Authorization` 非 `bp_dev_` 形态 | `401 unauthorized` | stage=token |
| 非白名单 Origin | `403 origin_not_allowed` | stage=origin |
| 子协议正确、token **形态合法但不存在** | **`101 Switching Protocols`** → 随后 `hello timeout` | Upgrade 只校验 token **形态**，设备存在性留到 hello；与源码注释一致，非缺陷 |

最后一种情况说明：**Upgrade 层不校验 token 是否真实存在**，任意形态合法的 `bp_dev_…` 都能拿到 101 并占用一个连接直到 hello 超时。这是既定设计（`link-server.ts:74` 明列「token 形态」属于 Upgrade 前预检），但它意味着 Upgrade 面存在一个可被匿名触发的握手等待窗口。已作为观察项记录，不改变九项判定。

## 7. 阻断根因（可复核的四条证据）

1. **所有设备路由都要求用户 JWT**：`cloud/src/mcp-devices/routes.ts:88` `const requireAuth = createRequireAuth(ctx)`，身份只从 `authClaims.userId` 取。
2. **用户 JWT 的唯一来源是 OAuth 登录**：`/oauth/authorize` 被本阶段禁止，故无法自建会话。
3. **Staging 从未有过已配对设备**：`mcp_devices=0`、`mcp_grants=0`、`mcp_sessions=0`，且 cloud 容器生命周期内 `link_established` 计数 = **0**。
4. **本地也没有可复用的登录态**：`account/` 不存在；`auth_sessions` 只存 `refresh_token_hash`（列清单实测），**数据库里不存在可导出的访问令牌**；仓库内也没有免 OAuth 的设备供给脚本（`cloud/scripts`、`Desktop/scripts` 均无 `mcp-devices/register` 调用方）。

因此 3–9 不是「没做」，而是**在给定约束下不可达**。任何绕过方式（伪造 JWT、注入 session、直接写 `mcp_devices`）都会同时违反本阶段禁止项与 R2A 的结论，本轮一律未采用。

## 8. 时间与日志

| 事件 | 时刻（UTC） |
|---|---|
| 预检 `/ready` | `11:47:24` → `connection_count=0` |
| 负例 A / B 探测 | `11:47–11:48` |
| Desktop 启动 | `11:48:34`（`[boot] main module loaded`） |
| Desktop 未配对时 `/ready` | `11:49` → 仍为 0 |
| Cloud 重启 | `11:49:50`（`started=2026-12-08T11:49:50.383Z`） |
| `/ready` 恢复 | **4.78 s** 后 200，`instance_id` 轮换为 `gw_38236528` |

Cloud 关键事件（本轮窗口）：`link_upgrade_rejected`（stage=`origin` / `subprotocol` / `token`）、`link_upgrade_accepted`（仅 2 次，来自 raw 探测）、`link_hello_timeout`（2 次），**`link_established` = 0**。

## 9. 副作用与清理

| 项 | 结果 |
|---|---|
| 新增用户 / 设备 / Grant / OAuth Transaction | **无**：`users=2`、`identities=2`、`devices=0`、`grants=0`、`mcp_sessions=0`、`auth_sessions=3`、`auth_events=8`、`oauth_tx=0`、`oauth_codes=0` —— 与预检完全一致 |
| 本轮产生的连接 | 2 次 raw 101（均 hello timeout 结束），`connection_count` 已回 0 |
| Cloud 状态 | 重启后 healthy；caddy（Up 31h）、db（Up 2 weeks）**未被重启** |
| 临时文件 | 包装 App、CDP 驱动、探测输出**全部删除** |
| 残留进程 | 无 |
| 正式版 `brewphase.db` | SHA256 仍 `a60a9a6a…4108f`，目录 mtime 仍 `Dec 1 10:20:24` |
| 正式版 App 是否启动 | **未启动** |
| 正式版 Keychain | **未访问**（本轮只用到 R2D 测试条目，且未做任何授权操作） |
| 测试 profile `account/` | 仍不存在 |
| 是否撤销设备 | 无需（本轮未创建任何设备） |

## 10. 未解决问题与限制

1. **P1-1 未关闭**：3–9 全部 BLOCKED，根因是缺一个真实配对的设备身份。
2. **Upgrade 面的匿名等待窗口**（§6.1 第四行）：形态合法即可 101 并占用一个连接至 hello 超时。属既定设计，但建议在 P1-1 复验时一并观察其对连接数统计的影响。
3. **本轮无法验证**：真实 Desktop 的 Upgrade 头、Ed25519 验签、版本协商、心跳、断线重连、旧 connectionId 清理、`DEVICE_OFFLINE` 抖动。

### 解除阻断所需的人工/授权步骤（一次即够，不涉及代做凭据）

1. 用 R2D 测试构建（`~/brewphase-staging-test-build-r2d/…/BrewPhase Staging R2D.app`）以 `BREWPHASE_USER_DATA_DIR=~/Library/Application Support/BrewPhase-staging-4.2r2d` 启动；
2. 在「设置 → 云账户」点「使用 Google 登录」或「使用 GitHub 登录」完成一次 OAuth（Provider 控制台已配置，无需改任何 Secret）；
3. 回到「AI 连接 → 远程访问」点「开启…」→「配对新设备」，取确认码完成配对。

完成这三步后，`mcp_devices` 会变为 1、`account/` 出现，随后 3–9 可在同一次会话内连续观测（含一次 `docker compose restart cloud` 验自动重连），无需再改任何代码或配置。

## 11. 风险状态

| 编号 | 状态 | 说明 |
|---|---|---|
| **P1-1 WSS 真机验收** | **未关闭** | 2/9 PASS、7/9 BLOCKED、负例 2/2 PASS。**不得**以任何模拟/历史结果折算 |
| P1-2 ChatGPT OAuth / MCP 客户端 | 保持开放 | 未登录、未请求授权端点 |
| P1-3 备份恢复 | 保持**已关闭** | R2H 完成，本轮不重复演练 |
| P1-4 Feature UI | 保持开放 | 测试构建 UI 可用，正式版开关仍 `false` |
| P2-9 备份体系 | 保持开放 | 五个子问题全部仍待处理（未加密 / 无异地 / env 未备份 / dump 无 `--clean` / 无定期演练） |
| P2-8 Keychain 隔离 | 保持关闭 | 仅限 R2D 身份范围 |
| P3-4 safeStorage 异步 API | 保留 | 未在轮内触碰 |
| P3-5 Agent GUI / GPU | 保持已解除 | 本轮复用 launchd 方案成功启动真实 Desktop |
| Phase 4.3 | **冻结** | 未进入 |

## 12. 最终判定

```text
BLOCKED
PASS = 2（DNS、HTTPS）
FAIL = 0
BLOCKED = 7（Upgrade、子协议、握手、心跳、Ready 1、重启重连、路由表）
安全负例 A / B = 2/2 PASS
```

不给出 `WSS_REAL_DEVICE_ACCEPTANCE_PASS`：因为它要求九项全过，而本轮有七项在现有约束下不可达。也不判 FAIL：这七项没有任何一项出现「不符合预期」的实测结果，只是**没有被执行**。真实原因写在 §7，解除路径写在 §10。
