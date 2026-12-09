# Phase 4.2-R2K6 — Real Staging WSS Device Acceptance

> 结论：**P1-1 保持 OPEN**。真实 Staging 环境、隔离客户端、真实 OAuth 登录均已验证；设备配对三次均由真实 UI 发起，但**用户本人未在有效期内完成「确认信任这台设备」**，三次确认码全部过期、设备被撤销，`connection_count` 始终为 0。WSS 建连 / 心跳 / Cloud 重启自动重连不具备执行前提，标 BLOCKED / NOT RUN。**未写库、未注入凭据、未代点信任、未伪造任何连接证据。**
>
> 唯一取得的真实链路证据：DNS、TLS、健康、部署身份、成功 OAuth 登录、pending→revoked 的真实设备生命周期、两个真实安全负例及其状态不变证明。

---

## 1. Git 核验

| 项 | 结果 |
|---|---|
| 仓库 | `banmu123/BrewPhase`（remote origin `https://github.com/banmu123/BrewPhase.git`） |
| 基线 | `8b5b914c8c29c094e7227b8a78d7563b272100b5`（R2K5） |
| 本地分支 | `ops/remote-mcp-phase-4-2r2k6-wss-real-device-acceptance` |
| 起点状态 | clean，HEAD = 基线 |
| 远程分支 | 开始时 `ls-remote` **不存在** R2K6 分支；一次 `fetch` 报 `Empty reply from server`，重试后成功 |
| 其他 R2K6 命名分支 | 无 |
| 处理方式 | 未建重复分支、未 rewrite / force push、未覆盖任何引用；本轮报告完成后正常推送 |

## 2. Staging 环境身份（PASS）

| 项 | 实测 |
|---|---|
| DNS | `api.phase.commitbrew.com → 188.239.18.35` |
| TLS | `CN=api.phase.commitbrew.com`，SAN `DNS:api.phase.commitbrew.com`；有效期 2026-11-22 → 2027-02-20 |
| `/health` | HTTP 200 |
| `/ready` | `{"status":"ready","instance_id":"gw_38236528","connection_count":0}`（多次复查一致） |
| 容器 | `brewphase-cloud`、`brewphase-caddy`、`brewphase-db`，均 healthy |
| 部署来源 | `docker inspect brewphase-cloud` 的 compose 标签：`working_dir=/opt/brewphase-repo/cloud/deploy`，`config_files=/opt/brewphase-repo/cloud/deploy/compose.yaml`；另一份 `/opt/brewphase/cloud/deploy` **未**作为活动来源 |
| Caddy | `/etc/caddy/Caddyfile` 中 `/device-link` 由 `reverse_proxy` 原样转发到 gateway |

## 3. 隔离客户端（PASS）

| 项 | 值 |
|---|---|
| 源码 | R2K5 HEAD `8b5b914c` 全新 worktree 构建；feature-visibility 两入口为 `true`；含 Cloud Origin 修复 `cloudOrigin: cloudBaseUrl` |
| 构建 | `vite build --config vite.mcp.config.ts` exit 0；`electron-vite build` exit 0；手工签名后 `codesign --verify --deep --strict` 满足 Designated Requirement |
| App | `BrewPhase Staging R2K6`（v0.2.5） |
| Bundle ID | `com.brewphase.desktop.staging-r2k6` |
| userData | `~/Library/Application Support/BrewPhase-staging-4.2r2k6`（全新，未复制正式版 account/、remote/、Keychain） |
| Cloud Origin | `BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com` |
| CDP | `127.0.0.1:9336` 可用，启动日志确认 packaged=true 且 userData 正确 |

## 4. 真实账户登录（PASS）

通过账户中心「使用 GitHub 登录」完成真实 OAuth（浏览器内由用户本人操作）。UI 随后显示 `已登录` 与脱敏账户名（用户 A）。未读取、记录或输出密码、验证码、Access Token、Refresh Token、Cookie。未注入 JWT，未调用内部接口伪造账户。

## 5. 设备状态转换证据（BLOCKED）

| 次 | 发起时间（UTC） | Cloud device（脱敏） | 状态 | 结果 |
|---|---|---|---|---|
| 1 | 02:57:20 | `692c84c1…` | pending → revoked | 确认码 11:02 过期，用户未确认 |
| 2 | 03:27:52 | `5a916c08…` | pending → revoked | 确认码 11:32 过期，用户未确认 |
| 3 | — | — | — | 未再发起：任务书明确"不要反复提交无效确认请求"，停在人工闸门 |

- 每次都由真实 UI `api.remote.register()` 发起；pending 卡片显示设备名、平台、绑定账户、有效期与确认码（确认码不在本报告中记录）。
- App 最近错误：`device registration failed: expired`；连接状态 `已阻断（需处理）`，设备 `尚未配对`。
- Cloud 现存设备均为 `revoked`，**无任何 `active` 设备**；`mcp_grants` 计数 0；`connection_count=0`。
- 没有代点确认、没有写库改状态、没有伪造 claim_secret 或复用旧凭据。

**结论：设备信任这一人工闸门未完成 → WSS 成功判定全部不具备前提。**

## 6. WSS 九项验收

| # | 验收项 | 结果 | 依据 |
|---|---|---|---|
| 1 | DNS | **PASS** | `api.phase.commitbrew.com → 188.239.18.35` |
| 2 | TLS | **PASS** | CN/SAN 匹配、有效期未过期、正确 SNI 握手成功 |
| 3 | 真实 Desktop Upgrade | **BLOCKED** | 无 active 设备、`connection_count=0`；无真实升级帧 |
| 4 | 子协议 `brewphase.remote.v1` | **NOT RUN** | 依赖第 3 项 |
| 5 | Ed25519 Hello + Nonce | **NOT RUN** | 依赖第 3 项 |
| 6 | Heartbeat ≥3 次 / ≥60 秒 | **NOT RUN** | 无连接 |
| 7 | `connection_count` 0→1 | **NOT RUN** | 多次实测始终为 0 |
| 8 | Cloud 重启自动重连 | **NOT RUN** | 前置（稳定在线）不满足；**未执行重启**，避免无意义影响 Staging |
| 9 | 旧 connectionId 清理 | **NOT RUN** | 无连接记录 |

**HTTP 101 / Upgrade accepted / Hello / link_established 四者均未观测到，也没有互相替代。**

## 7. 安全负例（真实 Staging 网络边界）

| 项 | 操作 | 结果 |
|---|---|---|
| F1 未知 SNI | `--connect-to bogus.invalid:443:188.239.18.35` | TLS 边缘拒绝：`curl (35) tlsv1 alert internal error`，无 HTTP 响应码 |
| F1 伪造 Host | 正确 SNI + `Host: evil.example.com` | **421**（Caddy 边缘拒绝） |
| F2 不受信任 Origin | `Origin: https://evil.example.com`，HTTP/1.1 Upgrade，占位 token | **403** `{"error":"origin_not_allowed"}` |
| F3 合法 Origin 对照 | `Origin: https://api.phase.commitbrew.com`（BASE_URL 自动放行），占位 token | **401** `{"error":"unauthorized"}` —— Origin 检查通过，鉴权按预期拒绝占位凭据 |

负例前后只读状态对比：`mcp_devices` 仅含 revoked 记录（无新 active / pending 被创建），`mcp_grants=0`，`connection_count=0`，`instance_id=gw_38236528` 未变。**负例未产生未授权状态副作用。**

## 8. 首次登录 session pause 观察（记录，不修）

时间线：新 userData 启动（未登录）→ UI 显示「账户会话已结束」（`session` pause）；真实 OAuth 成功后 → 仍显示该原因（`boundUserId === null`，R2K3 `reconcile()` 仅在 `boundUserId !== null` 时清 session）；发起配对 → pending；若用户确认，`claimOnce()` 成功会清 session 与 security。

本次因确认码过期未走到 claim，故**该现象是否影响真实连接未被证明**。按任务书要求记录为独立缺陷，R2K6 分支不夹带状态机重构。

## 9. 测试与构建

本轮**未修改生产源码**，不重跑 R2K5 的全量测试。构建动作在 Stage B 已实际执行：`mcp:build` exit 0、`electron-vite build` exit 0、手工签名与 `codesign --verify` 通过。R2K5 记录的 unit 1536 / integration 801 / E2E 91 pass + 16 skip + 12 fail 保持原样，**不因本轮而改写**。

## 10. 安全不变量审计

未改 TLS / Ed25519 / Nonce / Origin / Host / Grant / Scope / 设备状态机；未注入凭据；未直接操作数据库；未访问正式用户数据；未关闭任何校验。负例全部通过且无副作用。

## 11. 风险状态

| 风险 | 状态 |
|---|---|
| P1-1 | **OPEN** —— 人工信任闸门未完成，九项未齐 |
| P1-2 | OPEN（真实 MCP OAuth / Inspector / 八工具未测） |
| P1-4 | OPEN（R2K5 全量 E2E 仍有 12 条既有失败） |
| P2-9 | OPEN（备份与恢复演练未做） |
| P1-3 | CLOSED（保持） |

## 12. 遗留问题与下一步

1. **唯一阻断**：需要用户本人在 App 里完成「确认信任这台设备」，并且必须在确认码有效期内点击。建议准备就绪后重新发起一次配对，拿到新码后立刻确认。
2. 完成设备信任后需重跑本报告的 3–9 节：Upgrade → Hello → 60 秒心跳 → `0→1` → Cloud 重启自动重连 → 旧连接清理。
3. 首次登录 session pause 的 UI 语义由独立后续任务处理，除非证明它阻断连接。
4. 回滚：本轮只有报告提交，`git revert` 即可；无生产代码、无配置、无数据变更。

## 13. 证据分级

| 结论 | 依据 |
|---|---|
| Staging 身份 / 部署来源 | 实测 DNS、证书、compose 标签、Caddyfile |
| 隔离客户端身份 | 实测 Bundle ID、签名 DR、启动日志、CDP |
| 真实 OAuth 登录 | 真实 UI 状态由未登录变 signed-in |
| pending → revoked | Cloud DB 只读查询 + App 错误文案 |
| 安全负例 | 真实 HTTP/TLS 请求与响应码 |
| WSS 九项中的 3–9 | **无证据（BLOCKED / NOT RUN）** |
