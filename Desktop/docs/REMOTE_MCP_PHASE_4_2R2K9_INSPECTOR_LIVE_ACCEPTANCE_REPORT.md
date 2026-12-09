# Phase 4.2-R2K9 — Inspector 真实 OAuth 与八工具验收

> 结论：**P1-2 保持 OPEN**。本轮把「为什么 Inspector 起不来」从"工具链问题"收敛为**一个确定的环境事实**：当前执行环境没有真实 stdin TTY，且沙箱禁止通过 AppleScript / LaunchServices 启动 Terminal.app（`-10004` 权限违例、`-10820` 无法启动）。按任务书要求，不再用后台 / 虚拟 PTY 替代，停在该人工闸门。
>
> 未修改任何 Cloud 代码；未注入 Token；未写库；未伪造 Grant。

---

## 1. Git

| 项 | 值 |
|---|---|
| 基线 | `feeacb19797afee6cfca5f93c444cae771f255de`（R2K8） |
| 本地 / 远程基线一致 | 是（`git rev-parse` 两侧相同） |
| 分支 | `ops/remote-mcp-phase-4-2r2k9-inspector-live-acceptance` |
| 生产代码改动 | **无**（仅新增执行脚本、README 与本报告） |

## 2. P0：本机环境检查（真实输出）

| 检查 | 结果 |
|---|---|
| `test -t 0`（stdin） | **no** |
| `test -t 2`（stderr） | yes |
| `node` / 版本 | `/Users/banmu/.workbuddy/binaries/node/versions/22.23.4-6/bin/node` / **v22.23.4** |
| 端口 6276 | **空闲**（`lsof` 无监听） |
| 运行中的 Inspector | 无（`pgrep` 无匹配；此前匹配到的只是自身 shell） |
| `~/.mcp-inspector` | 存在，`drwxr-xr-x banmu staff` |
| `~/.mcp-inspector/storage` | 存在，`drwxr-xr-x banmu staff`，内含 `oauth.json` / `oauth.json.lock`（**目录**，沙箱 broker 创建，`rm` 返回 `Operation not permitted`） |
| CIMD 文档 | `http=200`，`content-type: application/json; charset=utf-8` |

**关键：Inspector 的报错原文是「requires a TTY on stdin or stderr」。本环境 stdin 无 TTY，stdout 被重定向，只有 stderr 是 TTY —— 而 CLI 在重定向场景下仍判定为无交互能力。**

### 尝试启动真实 Terminal（用于获得真正的 TTY）

| 方式 | 结果 |
|---|---|
| `osascript -e 'tell application "Terminal" to do script …'` | **权限违例 (-10004)** |
| `open -a Terminal /tmp/r2k9-inspector.sh` | **-10820**（LaunchServices 拒绝） |

即：**当前会话既没有 TTY，也没有权限拉起一个有 TTY 的终端**。这不是猜测，是两条系统级拒绝。

## 3. P1：Inspector OAuth

**未启动。** 按任务书 §二「如果当前执行环境没有真实 TTY：停止 Inspector 自动运行」执行。

已准备可复现入口（提交在分支里）：

- `Desktop/docs/remote-mcp/r2k9/inspector-login.sh`
- `Desktop/docs/remote-mcp/r2k9/README.md`

脚本要点：隔离 `HOME=/tmp/r2k9-home`（绕开删不掉的锁）、固定 `@modelcontextprotocol/inspector@2.18.0`、CIMD `r2k7-inspector`、回调 `127.0.0.1:6276/oauth/callback`、日志写 `/tmp/r2k9-inspector.log`。

执行方式（由账户所有者在其 Terminal 中）：

```
sh Desktop/docs/remote-mcp/r2k9/inspector-login.sh
```

## 4. P2–P4：CIMD / initialize / tools/list / 八工具

| 项 | 结果 | 说明 |
|---|---|---|
| Cloud 收到 authorize 请求 | **NOT RUN** | 无 Inspector 会话 |
| CIMD 被抓取 / 落 `mcp_oauth_clients` | **NOT RUN** | 同上（R2K8 已验证实现路径，但本轮无真实抓取记录） |
| Token Endpoint / PKCE | **NOT RUN** | 同上 |
| `mcp_grants` 新增 | **NOT RUN** | 当前仍为 0 |
| `initialize` | **NOT RUN** | — |
| `tools/list` | **NOT RUN** | 不凭源码猜八个工具名 |
| 八工具调用（含空数据 / 不存在资源 / 非法参数 / 网络异常 / Desktop 不可服务） | **NOT RUN** | — |

## 5. P5：六个安全负例

C（撤销 Grant）、D（Scope 不足）、E（Desktop Offline）、F（Device Revoked）、G（多用户隔离）、H（只读无副作用）**全部 NOT RUN** —— 前提是存在真实 Grant 会话；且任务书禁止为测试撤销唯一 active 设备。

沿用 R2K7 实测的 A/B 两项（无 Bearer / 占位 Bearer → 401）仍然成立。

## 6. P6：ChatGPT

**BLOCKED**：需账户所有者在 ChatGPT 界面添加 `https://api.phase.commitbrew.com/mcp` 并完成授权。无法自动化，也不与 Inspector 互相折算。

## 7. 数据库与运行状态（本轮未产生任何写入）

| 项 | 值 |
|---|---|
| `mcp_devices` 最新 | `6dabaf77… active` |
| `mcp_grants` | 0 |
| `mcp_oauth_clients` | 0 |
| `/ready` | `instance_id=gw_e455a7e0`，`connection_count=1` |
| AS 元数据 CIMD | `true`（R2K8 部署结果） |

## 8. 风险状态

| 风险 | 状态 |
|---|---|
| P1-1 | **CLOSED**（保持） |
| **P1-2** | **OPEN** |
| P1-3 | CLOSED |
| P1-4 | OPEN |
| P2-9 | OPEN |

## 9. 唯一阻塞与下一步

**阻塞的本质是「没有 TTY 的执行环境」，不是 Cloud、不是 CIMD、不是 Inspector 版本。**

账户所有者在自己的 Terminal 执行 §3 的命令后：

1. 浏览器弹出授权页 → 用 Chenzk 账户 Approve；
2. 我可在同一 `HOME=/tmp/r2k9-home` 下用 `--stored-auth-only` 复用已存凭据，继续跑 `initialize`、`tools/list`、八工具与 C/D/E 负例（token 不出现在输出中）；
3. 需同时核对：`mcp_oauth_clients` 新增 `cdn.jsdelivr.net` 开头记录且 `registration_source=cimd`、`mcp_grants` 出现 Grant、Scope 与批准范围一致。

## 10. 回滚

本轮无生产代码改动。`git revert` 只回滚脚本与报告；Staging 无变更；数据无变更。

## 11. 证据分级

| 结论 | 依据 |
|---|---|
| 无 TTY | `test -t 0/2` 真实输出 |
| 无法拉起 Terminal | `osascript -10004`、`open -10820` |
| 端口 / 进程 / 锁状态 | `lsof`、`pgrep`、`ls -ld` |
| CIMD 文档可用 | 真实 HTTP 200 + content-type |
| OAuth / 工具 / 负例 | **无证据（NOT RUN）** |
