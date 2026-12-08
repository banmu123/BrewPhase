# Phase 4.2-R2J — WSS 真机验收补完（P1-1）

> 性质：**只读前置条件核验 + 配置漂移检查**。未启动 R2D App（无有效登录态，重复启动无意义），未发起任何 OAuth 或 Remote MCP 授权请求，未创建用户 / 设备 / Grant / OAuth Transaction，未注入 JWT，未写数据库，未改源码，未重启 Cloud / Caddy / PostgreSQL，未触碰正式版数据与 Keychain。
>
> 结论：**`BLOCKED`**。本阶段要求的人工前置条件（Cloud 账户登录 + 设备配对）**实际未发生**，第 3–9 项全部无法执行。P1-1 **保持未关闭**。同时本轮发现并记录一处**文档事实纠正**：R2I/R2H 引用的部署目录不是线上实际生效的那一份。

---

## 1. Git

| 项 | 值 |
|---|---|
| 仓库 | `banmu123/BrewPhase` |
| 固定基线 | `b7a9739d82380826a364cc5eeea747629e8538a8`（= R2I 远程 HEAD，已核对） |
| 基线分支 | `ops/remote-mcp-phase-4-2r2i-wss-real-device-acceptance` |
| 本阶段分支 | `ops/remote-mcp-phase-4-2r2j-wss-real-device-completion`（从上述 SHA 创建） |
| 产品代码 / 配置改动 | **无**（仅新增本报告） |
| 合并 main / force push / 改写 R2I 历史 | **无** |

## 2. 人工前置条件验证：**未达成**

任务书声明「用户已在 R2D 测试环境完成登录与配对」。逐项核对结果如下——**没有一项成立**。

| 前置条件 | 判定 | 实测证据 |
|---|---|---|
| `account/` 存在 | **FAIL** | `~/Library/Application Support/BrewPhase-staging-4.2r2d/account` **不存在**；`credentials.json` 不存在 |
| Cloud 账户已绑定 | **FAIL** | 同上（无凭据文件即无登录态） |
| 设备已配对 | **FAIL** | Staging `mcp_devices` 计数 = **0**（`device_status=(none)`、`device_last_seen=-`） |
| 用户 / 会话状态有变化 | **FAIL** | `users=2`、`user_identities=2`、`auth_sessions=3`、`auth_events=8`、`oauth_transactions=0` —— 与 R2I 收尾时**完全一致** |
| R2D App 在 R2I 之后被启动过 | **FAIL** | `logs/main.log` 最后一条是 R2I 我自己关闭时的 `[quit] db closed`（`2026-12-08T11:49:14Z`），日志 mtime 与 profile 目录 mtime 均停在 `19:49:14`（本地） |
| 其它测试 profile 有登录态 | **FAIL** | `-4.2r2b` / `-4.2r2c` / `-4.2r2g` 三个 profile 的 `account/` 均为 absent |
| 云侧存在连接 | **FAIL** | `/ready` → `connection_count=0` |

补充：`data-location.json` 不存在，说明数据目录没有被改到别处——不存在"登录态写在另一个目录"的可能。

**结论**：登录与配对没有发生。按任务书 §二，判定 `BLOCKED`，并列缺失项如下：

1. R2D 测试 App 自 R2I 结束后**未再启动**；
2. 「设置 → 云账户」的 Google / GitHub 登录**未完成**（无 `account/`）；
3. 「AI 连接 → 远程访问」的「开启…」与「配对新设备」**未完成**（`mcp_devices=0`、`mcp_grants=0`）。

因此无法获得真实设备 Token 与用户认证上下文。第 3–9 项**一项都没有执行**——不是失败，是不可达。

## 3. Staging 环境身份（P0 基线）

| 项 | 实测 |
|---|---|
| 主机 | `hcss-ecs-11f8`，公网 `188.239.18.35`（DNS 复核仍指向此处） |
| Compose 项目 | `brewphase` |
| **线上 compose 文件** | `/opt/brewphase-repo/cloud/deploy/compose.yaml`（容器标签 `com.docker.compose.project.config_files` 实测） |
| 容器 | `brewphase-caddy`（Up 32h）、`brewphase-cloud`（Up 26m）、`brewphase-db`（Up 2 weeks），全部 healthy |
| PostgreSQL | 16.16 |
| 运行中容器的生效配置 | `BASE_URL=https://api.phase.commitbrew.com`、`BREWPHASE_DOMAIN=api.phase.commitbrew.com`、`GATEWAY_ALLOWED_HOSTS=[]`、`CORS_ORIGINS=[]`、`GATEWAY_EXPECTED_REPLICAS=1`、`NODE_ENV=production` |
| Cloud 副本数 | **1** |
| `instance_id` | `gw_38236528`（R2I 重启后轮换所得，至今未变） |
| `connection_count` | **0** |
| 设备 / 授权 | `mcp_devices=0`、`mcp_grants=0`、`mcp_sessions=0` |
| 用户 / 会话 | `users=2`、`user_identities=2`、`auth_sessions=3` |
| `/health` / `/ready` | 200 / 200 |
| Secret 存在性（只核非空，不记值） | R2I 已核：`JWT_SIGNING_KEY`、`SESSION_TOKEN_PEPPER`、双 Provider Secret、`MCP_BROWSER_SESSION_KEY` 均非空；本轮未读取 |

## 4. R2I 已 PASS 项的继承依据（含一处事实纠正）

### 4.1 漂移检查结果：**未漂移**

| 检查项 | R2I 记录 | 本轮实测 | 判定 |
|---|---|---|---|
| DNS A 记录 | `188.239.18.35` | `188.239.18.35` | 未变 |
| 证书主体 / 有效期 | `CN=api.phase.commitbrew.com`，至 `Feb 20 11:44:32 2027 GMT` | 同值 | 未变 |
| `BASE_URL` | `https://api.phase.commitbrew.com` | 同值（**取自运行中容器**） | 未变 |
| `BREWPHASE_DOMAIN` | `api.phase.commitbrew.com` | 同值（取自运行中容器） | 未变 |
| `GATEWAY_ALLOWED_HOSTS` | 空 → 由 BASE_URL 推导 | 空 | 未变 |
| `CORS_ORIGINS` | 空 | 空 | 未变 |
| Caddy `strict_sni_host` | `on` | 生效配置中仍为 `on`（容器内文件） | 未变 |
| Cloud 副本数 | 1 | 1 | 未变 |

因此 **R2I 的 4 项 PASS（DNS、HTTPS/TLS、Host-SNI 负例 A、Origin 负例 B）可以继续继承**，本轮不重复执行无意义的探测。

### 4.2 必须记录的纠正：R2I/R2H 引用的部署目录不是线上那一份

本轮核对容器挂载时发现：

| 路径 | Caddyfile SHA256 | 是否含 `strict_sni_host` | 地位 |
|---|---|---|---|
| `/opt/brewphase-repo/cloud/deploy/` | `e7237edc…7872` | **含**（1 处） | **线上实际生效**（compose 标签与容器挂载均指向此处） |
| `/opt/brewphase/cloud/deploy/` | `8b2eb1e7…baeb` | **不含** | 另一份副本（R2I/R2H 读的是这一份） |

影响评估：

- **验收结论不受影响**：R2I 的负例 A 是**实测行为**——SNI 正确 + `Host: evil.example.com` → 421，未知 SNI → TLS `alert 80`。本轮已确认生效配置确实含 `strict_sni_host on`，机制归属成立。
- **需要纠正的是引用来源**：R2I §2 与 R2H §3.1 记录的「部署目录」应指向 `/opt/brewphase-repo/cloud/deploy/`。本轮已改用**运行中容器**的实际环境变量作为权威值（上表）。
- **对 R2H 的影响**：`backup.sh` 用的是 `/opt/brewphase/cloud/deploy/compose.yaml`，两个目录的 compose 项目名同为 `brewphase`，`docker compose exec` 按项目名解析，实际仍操作到线上 `brewphase-db`；R2H 恢复出的数据与当日的真实产物一致，**结论不变**。但这属于配置布局的隐晦点，已登记为观察项（§7）。

## 5. 第 3–9 项验收矩阵：全部 BLOCKED（未执行）

| # | 项目 | 判定 | 说明 |
|---|---|---|---|
| 3 | 真实 Desktop WebSocket Upgrade | **BLOCKED** | 无登录态 → 无设备 Token → 客户端不会发起 Upgrade；`mcp_devices=0` |
| 4 | 真实子协议协商 | **BLOCKED** | 同上；本轮**不**引用 R2I 的裸探测结果冒充 |
| 5 | Ed25519 真实握手 / `link_established` | **BLOCKED** | 无设备即无 hello；容器自创建以来的累计日志中 `link_established` = **0**（`link_upgrade_accepted` = 14，均为历史探测；`link_heartbeat_timeout` = 0） |
| 6 | 真实心跳（≥3 周期 / ≥60 s） | **BLOCKED** | 无长连接可观察 |
| 7 | `/ready` 0 → 1 | **BLOCKED** | 0 侧已多次实测；1 侧无法制造 |
| 8 | Cloud 重启 + 自动重连 | **BLOCKED（未执行重启）** | 无连接可观察重连，重启只会造成无证据的扰动；R2I 已测过重启恢复 4.78 s 与 `instance_id` 轮换，本轮不重复 |
| 9 | 重启后路由表 | **BLOCKED** | 无旧 connectionId 可验证清理 |

小计：**PASS 0 / FAIL 0 / BLOCKED 7**（本轮新增执行项为 0，全部为不可达）。

明确声明：**本阶段没有产生任何一条可用于关闭 P1-1 的证据**。第 8 项尤其没有被"Cloud 恢复健康"冒充为自动重连成功——因为根本没有客户端。

## 6. 副作用检查（前后对比）

| 项 | 数值 | 与 R2I 结束时 |
|---|---|---|
| `users` | 2 | 相同 |
| `user_identities` | 2 | 相同 |
| `mcp_devices` | 0 | 相同 |
| `mcp_grants` | 0 | 相同 |
| `mcp_sessions` | 0 | 相同 |
| `auth_sessions` | 3 | 相同 |
| `auth_events` | 8 | 相同 |
| `oauth_transactions` | 0 | 相同 |
| `oauth_codes` | 0 | 相同 |

其余：

| 检查 | 结果 |
|---|---|
| Cloud 是否重启 | **否**（Up 26m 是 R2I 那次重启的延续） |
| Caddy / PostgreSQL 是否重启 | **否**（Up 32h / Up 2 weeks） |
| 是否新增设备 / Grant | **否** |
| 是否撤销既有设备 | **否**（本来就没有设备；用户后续配对的那台不会被动） |
| R2D profile 的 `account/` | 仍不存在（未清空、未删除任何东西） |
| 正式版 `brewphase.db` SHA256 | `a60a9a6af229a570cdd9ded962e12f1ebf7df7d2cbbdc1e0b704472231a4108f`（与 R2I/R2H 一致，**未变**） |
| 正式版 App 是否启动 | **未启动** |
| 正式版 Keychain | **未访问** |
| 本机临时文件 / 进程 | 本轮未创建包装 App、未开 CDP、无残留 |

## 7. 未解决风险与观察项

1. **P1-1 继续开放**：九项中 2 PASS + 7 BLOCKED，两个负例继承 PASS。缺的是真实设备身份，不是代码或配置。
2. **观察项（新）**：线上栈在 `/opt/brewphase-repo/cloud/deploy`，另有一份 `/opt/brewphase/cloud/deploy` 副本与其不一致（Caddyfile 缺 `strict_sni_host`、mtime 停在 2026-11-22）。任何"读配置下结论"的操作都必须以**运行中容器**为准。建议后续统一为单一部署目录或明确标注只读副本，避免再次误引。
3. **R2I 的 Upgrade 匿名 101 观察项**：本轮无法进一步观察（无真实连接），保持「既定设计、未证实资源耗尽」的原始定性，不升级为漏洞。

## 8. P1-1 最终判定

```text
BLOCKED
九项：PASS 2（DNS、HTTPS，继承 R2I 且本轮复核无漂移）
      FAIL 0
      BLOCKED 7（第 3–9 项，均未执行）
安全负例：A PASS、B PASS（继承 R2I，配置边界未漂移）
```

**不关闭 P1-1**，不给出 `WSS_REAL_DEVICE_ACCEPTANCE_PASS`。

### 解除阻断的确切步骤（完成后可一次性跑完 3–9）

1. 启动 R2D 构建：
   ```bash
   mkdir -p "$HOME/Library/Application Support/BrewPhase-staging-4.2r2d"
   env -u ELECTRON_RUN_AS_NODE \
     BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com \
     BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/BrewPhase-staging-4.2r2d" \
     "/Users/banmu/brewphase-staging-test-build-r2d/mac-arm64/BrewPhase Staging R2D.app/Contents/MacOS/BrewPhase Staging R2D"
   ```
2. 「设置 → 云账户」→「使用 Google 登录」或「使用 GitHub 登录」，在浏览器完成一次正常登录（不要点「配对新设备」之前先关掉窗口，保持 App 运行）。
3. 「AI 连接 → 远程访问」→「开启…」→「配对新设备」，按确认码完成配对。

判定完成的客观标志（我可以自行复核，不需要转述）：`account/` 出现 + `mcp_devices=1`（status 正常）+ `/ready` 出现 `connection_count=1`。此后第 3–9 项（含一次 `restart cloud` 验自动重连）可在同一次会话内连续完成。
