# Phase 4.2-R2K6 — Real Staging WSS Device Acceptance

> 结论：**P1-1 CLOSED**。真实 R2K5 Desktop（`BrewPhase Staging R2K6`）在真实 Staging Cloud 上完成设备信任、WSS Upgrade、Ed25519 Hello、60 秒以上心跳、`connection_count` 0→1、Cloud 重启自动重连、旧连接清理；两个安全负例在连接存在时复测通过且无副作用。
>
> 过程说明：前三次配对（02:57、03:27 UTC）均因确认码过期、用户未在有效期内点击「确认信任这台设备」而失败；第四次（03:49 UTC）由用户本人完成确认，设备 `6dabaf77` 进入 `active`。**没有写库造 active、没有注入凭据、没有代点信任。**

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `8b5b914c8c29c094e7227b8a78d7563b272100b5`（R2K5） |
| 分支 | `ops/remote-mcp-phase-4-2r2k6-wss-real-device-acceptance` |
| 远程 | 开始时不存在，本轮报告完成后正常 `push -u`；无 force push、无 rewrite、未合并 main |
| 生产代码 | **零修改**（仅报告） |

## 2. Staging 环境身份（PASS）

| 项 | 实测 |
|---|---|
| DNS | `api.phase.commitbrew.com → 188.239.18.35` |
| TLS | `CN=api.phase.commitbrew.com`，SAN `DNS:api.phase.commitbrew.com`；2026-11-22 → 2027-02-20 |
| `/health` | 200 |
| 部署来源 | `brewphase-cloud` 的 compose 标签：`/opt/brewphase-repo/cloud/deploy`（另一份 `/opt/brewphase/cloud/deploy` 未被使用） |
| 容器 | `brewphase-cloud` / `brewphase-caddy` / `brewphase-db`，均 healthy |
| 重启前实例 | `instance_id=gw_38236528`，`connection_count=0` |
| 重启后实例 | `instance_id=gw_364b9727`，`connection_count=1` |

## 3. 隔离客户端（PASS）

| 项 | 值 |
|---|---|
| 源码 | R2K5 HEAD `8b5b914c` 全新 worktree；Cloud Origin 修复在位；两 feature flag 为 true |
| 构建 | `vite build --config vite.mcp.config.ts` exit 0；`electron-vite build` exit 0；手工签名后 Designated Requirement 校验通过 |
| App | `BrewPhase Staging R2K6` v0.2.5 |
| Bundle ID | `com.brewphase.desktop.staging-r2k6` |
| userData | `~/Library/Application Support/BrewPhase-staging-4.2r2k6`（独立，未复制正式版凭据） |
| Cloud | `https://api.phase.commitbrew.com` |

## 4. 真实账户登录（PASS）

真实 GitHub OAuth（浏览器内由用户完成）→ UI `已登录`（账户脱敏：用户 A）。重启 App 后仍 `已登录`，说明会话持久化正常。未读取或输出任何 Token / Cookie / 密码。

## 5. 设备状态转换

| 次 | UTC | 设备（脱敏） | 结果 |
|---|---|---|---|
| 1 | 02:57:20 | `692c84c1…` | 确认码 11:02 过期 → `revoked` |
| 2 | 03:27:52 | `5a916c08…` | 确认码 11:32 过期 → `revoked` |
| 3 | 03:49:12 | `6dabaf77…` | 用户本人确认 → **`active`**，`token_issued_at=03:49:20` |

- pending 卡片显示设备名 `Chenzk.local`、平台 `darwin`、绑定账户、有效期、确认码；确认码不写入本报告。
- 成功后 App：设备 `6dabaf77-dc62-4157-bb36-3494b797565b`，绑定用户 `93dcf13b…`（脱敏），`已开启`、`已连接`、`可服务=是`、`最近错误=无`、`重连次数=0`。
- pending 已清除，`配对新设备` 被"已经配对过设备"文案替代。

## 6. WSS 九项验收（9/9 PASS）

| # | 项 | 结果 | 证据 |
|---|---|---|---|
| 1 | DNS | **PASS** | `188.239.18.35`，与 Staging 一致 |
| 2 | TLS | **PASS** | 证书 CN/SAN 匹配、未过期、正确 SNI 握手成功 |
| 3 | 真实 Desktop Upgrade | **PASS** | Cloud 日志 `03:49:20.719Z link_upgrade_accepted method=GET` |
| 4 | 子协议 `brewphase.remote.v1` | **PASS** | 服务端 `link-server.ts:557` 缺子协议即 400 `subprotocol_required`；本次握手成功说明协商通过，且 `link_established version=1` |
| 5 | Ed25519 Hello + Nonce | **PASS** | `link_established` 在 `sendJson(helloOk)` 之后记录（`link-server.ts:880-935`）；日志 `03:49:21.059Z link_established connectionId=conn_acfac7fa9c52daf024 device=6dabaf77 version=1 serviceable=true`，无鉴权失败 |
| 6 | 心跳 ≥3 周期 / ≥60 秒 | **PASS** | 11:50:36→11:51:43 共 67 秒，`lastPongAt` 1796788221223 → 1796788241219 → 1796788261218 → 1796788301222（约每 20 秒一次，≥3 周期）；期间 `connection_count` 稳定为 1 |
| 7 | `connection_count` 0→1 | **PASS** | 11:43 重启后为 0；11:49 设备确认后为 1 |
| 8 | Cloud 重启自动重连 | **PASS** | 11:51:54 重启 → 11:51:59 `/ready` 恢复且 `instance_id` 变为 `gw_364b9727`；Desktop `reconnectAttempt=2` 后归 0，`lastPongAt` 于 11:52:17 恢复推进；**未重新登录、未重新配对、未手工点恢复** |
| 9 | 连接表清理 | **PASS** | 旧连接 `conn_acfac7fa9c52daf024` 仅出现在重启前 `link_established`（全量日志计数 1）；重启日志 `shutting_down SIGTERM connections=1`；新连接 `conn_7534e15ea20f41e324`（03:51:57）；`connection_count=1` 且重启后只有一条 `link_established`，无重复活跃连接 |

## 7. 安全负例（2/2 PASS，且在连接存在时复测）

| 项 | 操作 | 结果 |
|---|---|---|
| F1 未知 SNI | `--connect-to bogus.invalid:443:188.239.18.35` | TLS 边缘拒绝（`curl (35) tlsv1 alert internal error`，无 HTTP 码） |
| F1 伪造 Host | 正确 SNI + `Host: evil.example.com` | **421** |
| F2 不受信任 Origin | `Origin: https://evil.example.com` + 占位 token | **403** `{"error":"origin_not_allowed"}` |
| F3 合法 Origin 对照 | `Origin: https://api.phase.commitbrew.com` + 占位 token | **401** `{"error":"unauthorized"}`（Origin 通过、鉴权拒绝占位凭据） |

**副作用检查**：负例前后 `mcp_devices` 无新增 active/pending、`mcp_grants=0`、`connection_count` 保持 1、`instance_id` 未变。负例全部使用占位凭据，未使用真实 Device Token。

## 8. 首次登录 session pause 观察（已闭环，无需修复）

新 userData 启动（未登录）时 `pauseReasons` 含 `session`；首次登录后因 `boundUserId === null` 仍显示「账户会话已结束」。**设备确认成功后 `claimOnce()` 清除 session 与 security**，连接后 `diagnose().pauseReasons = []`，未阻断真实连接。结论：仅影响首次登录到配对完成之间的 UI 文案，不构成连接阻断；按任务书保留为独立 UI 缺陷，不在本轮修复。

## 9. 测试与构建

本轮**未改生产源码**，未重跑 R2K5 全量测试。实际执行：`mcp:build` exit 0、`electron-vite build` exit 0、手工签名与 `codesign --verify --deep --strict` 通过。R2K5 记录的 unit 1536 / integration 801 / E2E 91 pass + 16 skip + 12 fail 原样保留，不因本轮改写。

## 10. 安全不变量

未改 TLS / Ed25519 / Nonce / Origin / Host / Grant / Scope / 设备状态机；未直接写数据库；未导出凭据；未访问正式用户数据；未关闭任何校验。

## 11. 风险状态

| 风险 | 状态 |
|---|---|
| **P1-1** | **CLOSED**（9/9 + 负例 2/2 + 连接存在时复测无副作用） |
| P1-2 | OPEN（真实 MCP OAuth / Inspector / 八工具未测） |
| P1-4 | OPEN（R2K5 全量 E2E 仍有 12 条既有失败） |
| P2-9 | OPEN（备份与恢复演练未做） |
| P1-3 | CLOSED（保持） |

## 12. 遗留与下一步

1. 首次登录 session pause 的 UI 文案缺陷，交由独立任务修复（不影响连接）。
2. P1-2：MCP OAuth / Inspector / 八个只读工具的真实调用验收。
3. P1-4：先处理 R2K5 记录的 12 条既有 E2E 失败，再补齐视觉复核。
4. 回滚：本轮只有报告提交，`git revert` 即可；无生产代码/配置/数据变更，Staging 设备 `6dabaf77` 保持 active，可继续用于后续验收。

## 13. 证据分级

| 结论 | 依据 |
|---|---|
| DNS / TLS / 部署身份 | 实测命令输出 |
| 隔离客户端身份 | Bundle ID、签名 DR、启动日志、CDP |
| 登录 | 真实 OAuth 后 UI `已登录`，重启后仍保持 |
| 设备 active | Cloud DB 只读查询 `status=active` + `token_issued_at` |
| Upgrade / Hello / 心跳 / 重连 / 清理 | Cloud 运行日志 + Desktop `diagnose()` 时间序列 + `/ready` |
| 安全负例 | 真实 HTTP/TLS 请求与响应码，前后状态对比 |
| 未执行项 | 无（九项与负例均取得真实证据） |
