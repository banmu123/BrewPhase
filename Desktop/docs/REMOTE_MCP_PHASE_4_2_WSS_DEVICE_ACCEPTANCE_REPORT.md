# Phase 4.2 — WSS Real Device Acceptance 报告

> 仓库：`banmu123/BrewPhase`｜工作分支：`ops/remote-mcp-phase-4-2-wss-device-acceptance`
> 基础提交：`ef0df5dc9d14b9005c3f9bc5c0dd6d62ab943af4`（4.1 R1）
> 报告日期：2026-12-07｜时区：Asia/Shanghai（GMT+8）
> 性质：真实环境验收。**核心 9 项未执行 → 结论 BLOCKED**，但完成了目标指纹、边缘安全负例与代码级回归
> **修订（4.2R）**：N2 原摘要「5/5」与 §7 的六条场景不符，已改为「4/4 恶意拒绝 + 正常允许 + 无 Origin 不绕过」；探针账目（19 次尝试 / 17 次到 Cloud / 2 次 Caddy）复核无误，详见 `REMOTE_MCP_PHASE_4_2R_HOST_HARDENING_AND_DEVICE_PROVISIONING_REPORT.md` §6。

---

## 0. 结论

**`BLOCKED`**

| 项 | 结果 |
|---|---|
| Staging 目标指纹 | **PASS**（主机 / DNS / 镜像 / 容器 / DB / health / ready 全部与 4.1 R1 一致） |
| 真实 Desktop WSS 9 项 | **0/9 按真机标准通过**（本机无已配对测试设备，`mcp_devices=0`；WSS-01/02 仅有边缘探针） |
| Host 负例（N1） | **FAIL**：伪造 Host 在 Caddy 边缘得到 `200` 空响应，未到达 Cloud（预期 403） |
| Origin 负例（N2） | **PASS**（4/4 恶意 Origin 拒绝；正常 Origin 允许；无 Origin 不绕过认证） |
| 其他协议边界 | **PASS**（5/5） |
| 日志隐私 | **PASS**（抽查窗口内敏感模式 0 命中） |
| 代码级回归 | Desktop 89/89 PASS；Cloud 本地未运行（环境缺 PG），源码与 CI 已验证提交一致 |
| P1-1 | **未关闭** |
| 风险计数 | **P0 = 0｜P1 = 4｜P2 = 7（新增 1）｜P3 = 3** |

原因一句话：**服务器就绪、攻击面负例跑通，但这台 Mac 上没有配对过的测试设备，也没有可用的 Staging 测试账号，真实 Electron 连接无法发起。**

---

## 1. Git 基线

```
$ git fetch --prune origin
$ git rev-parse HEAD
ef0df5dc9d14b9005c3f9bc5c0dd6d62ab943af4
$ git rev-parse origin/ops/remote-mcp-phase-4-1-staging
ef0df5dc9d14b9005c3f9bc5c0dd6d62ab943af4
$ git status --short
（空）
$ git branch -a --list "*4-2*"
（空：分支不存在，新建）
$ git checkout -b ops/remote-mcp-phase-4-2-wss-device-acceptance \
    origin/ops/remote-mcp-phase-4-1-staging
```

- 分支从 `origin/ops/remote-mcp-phase-4-1-staging` 创建，不是 main / feature。
- 建后 `git branch --unset-upstream`，避免误推到 4.1 分支。
- 本阶段只新增本报告，未改 Cloud / Desktop / iOS 代码。

---

## 2. Staging 目标指纹（只读 SSH + 只读 HTTP）

| 项 | 实测值 | 与 4.1 R1 记录 |
|---|---|---|
| 主机名 | `hcss-ecs-11f8` | ✅ 一致 |
| DNS A 记录 | `188.239.18.35` | ✅ 一致 |
| Cloud 镜像（完整 ID） | `sha256:57b8590a2fb4590141c9f348caa44e8de088d1bb87d14170051aeffd043d62f7` | ✅ 前缀 `57b8590a2fb4` 一致 |
| 镜像构建时间 | `2026-12-07T12:42:21.729907966+08:00` | 与 R1 部署时段吻合 |
| 容器 | `brewphase-caddy` / `brewphase-cloud`（Up 17 min，healthy）、`brewphase-db`（Up 2 weeks，healthy） | ✅ 三容器各一 |
| PostgreSQL 版本 | `postgres:16-alpine` | ✅ |
| Migration 版本 | `drizzle.__drizzle_migrations` = **7** | ✅ 6 → 7 |
| 数据库计数 | `users=2｜auth_sessions=3｜mcp_devices=0｜mcp_grants=0` | ✅ 与 R1 完全一致 |
| `/health` | `200` `{"status":"ok","service":"brewphase-cloud"}` | ✅ |
| `/ready` | `200` `{"status":"ready","instance_id":"gw_bc2ccc57","connection_count":0}` | ✅ |
| TLS | `TLSv1.3`，`CN=api.phase.commitbrew.com`，Let's Encrypt（YE2），2026-11-22 → 2027-02-20 | ✅ |
| HTTP → HTTPS | `308` → `https://api.phase.commitbrew.com/health` | ✅ |

**代码版本说明**：镜像没有 `org.opencontainers.image.revision` 标签，无法从镜像自证源码提交号；
当前证据是「镜像 ID 与 R1 部署记录一致 + 部署时间吻合」。属于**间接证据**，在 §11 记为 NOT VERIFIED 细项。

---

## 3. Cloud / Desktop 版本

| 端 | 版本 / 标识 |
|---|---|
| Cloud | 镜像 `57b8590a2fb4…`（对应部署提交 `1118f05d`，见上节说明） |
| Desktop（本机已安装） | `/Applications/BrewPhase.app`，`CFBundleShortVersionString = 0.2.5`，构建于 2026-11-29 |
| 本机 Remote 状态 | userData 下**没有 `remote/` 目录**（从未在本机配对过设备） |

---

## 4. 测试设备状态

| 项 | 结果 |
|---|---|
| Staging 已注册设备数 | **0**（只读 SQL：`select count(*) from mcp_devices` → `0`） |
| 本机已配对设备 | **无**（userData 无 `remote/`，无 `device.json` / `state.json`） |
| 可用 Staging 测试账号 | **无**（未获得测试账号凭据；不得使用现有真实用户会话） |
| 是否尝试绕过 UI 注册 | **否**（未 INSERT、未改状态、未读 device_token、未导出私钥） |

**这是本阶段 BLOCKED 的唯一根因**：没有设备凭据，就无法发起带 `Authorization: Bearer bp_dev_…` 的真实
Electron 连接；用 Node `ws` 发一个「成功的 hello」属于明令禁止的伪造，本报告未做。

---

## 5. 九项真机验收结果

| # | 项 | 状态 | 证据 / 原因 |
|---|---|---|---|
| WSS-01 | TLS 与真实 WSS 入口 | **NOT VERIFIED（边缘 PASS）** | 边缘侧实测：TLSv1.3 握手成功、`101 Switching Protocols`、`link_upgrade_accepted` 有记录；但发起方是审计探针而非 Electron 主进程，不能算真机通过 |
| WSS-02 | 真实 Upgrade 头部 | **NOT VERIFIED** | Electron `net.WebSocket` 实际发送的头未采集。边缘行为已验证：带 `Authorization` + 子协议可升级；Origin 缺失也能升级（随后 hello 超时），符合「Origin 不是认证」的设计 |
| WSS-03 | 真实设备身份握手 | **BLOCKED** | 无已配对设备 / 无私钥，无法生成真实 hello 与 Ed25519 签名 |
| WSS-04 | hello_ok 与授权上下文 | **BLOCKED** | 同上；且 `mcp_grants=0`，即使连上也应是空 grants（预期而非缺陷） |
| WSS-05 | 真实心跳稳定性（≥90s，≥4 拍） | **BLOCKED** | 无连接可维持 |
| WSS-06 | 连接状态与路由表 0 → 1 | **BLOCKED** | `/ready` 实测仍为 `connection_count=0`（无连接） |
| WSS-07 | 真实断线重连 | **BLOCKED** | 无连接可断 |
| WSS-08 | 正常断开清理 1 → 0 | **BLOCKED** | 无连接可清 |
| WSS-09 | 日志与稳定性复核 | **PARTIAL** | 已对 30 分钟窗口做事件与敏感模式抽查（§9）；但「真实连接期间」的日志不存在 |

---

## 6. Host 负例（N1）——**FAIL**

| 用例 | 请求 | 实测 | 预期 | 判定 |
|---|---|---|---|---|
| 1 | `Host: api.phase.commitbrew.com`（正确） | `101 Switching Protocols` | 可继续 | ✅ |
| 2 | `Host: evil.example.com` | **`HTTP/1.1 200 OK`，`Content-Length: 0`，`Server: Caddy`，无 `Via` 头** | 403 | ❌ |
| 3 | `Host: evil` + `X-Forwarded-Host: evil` | 200 空响应（同上，未到 Cloud） | 403 | ❌（同因） |
| 4 | 合法 Host + `X-Forwarded-Host: evil` | `101`，与基线一致 | 不得因 XFH 改变行为 | ✅ 未被绕过 |

**关键证据**：Cloud 日志中 `host_not_allowed` 计数 = **0**，说明伪造 Host 的请求**从未到达 Cloud**；
Caddy 对未知 Host 直接返回空 `200`（没有反向代理到 `cloud:3000`，故无 `Via: 1.1 Caddy`）。

**影响**：安全上没有越权（空响应、无应用数据），但与验收预期「必须 403」不符，且**监控盲区**——
Host 伪造尝试在 Cloud 侧完全不可见。已在 §12 记为 **P2-7**，并明确：N1 未通过，P1-1 不能仅凭设备测试关闭。

---

## 7. Origin 负例（N2）——**PASS**

| # | Origin | 实测 | 判定 |
|---|---|---|---|
| 1 | `https://api.phase.commitbrew.com` | `101`（进入握手，5s 后 hello 超时） | ✅ 允许 |
| 2 | `https://evil.example.com` | `403`（`stage=origin`） | ✅ 拒绝 |
| 3 | `https://api.phase.commitbrew.com.evil.example.com` | `403` | ✅ 拒绝（无后缀匹配） |
| 4 | `https://api.phase.commitbrew.com:8443` | `403` | ✅ 拒绝（端口精确） |
| 5 | `http://api.phase.commitbrew.com` | `403` | ✅ 拒绝（scheme 精确） |
| 6 | 不带 Origin | `101` → 5s `link_hello_timeout` | ✅ 不绕过认证（未提供设备凭证即无法建立） |

补充：`/health` 带 `Origin: https://evil.example.com` 时**无任何 `Access-Control-*` 响应头**，
WSS 白名单没有扩大 HTTP CORS。

---

## 8. 其他协议边界——**PASS**

| 用例 | 实测 | 预期 |
|---|---|---|
| 错误 path `/device-lin` | `404` | 404 ✅ |
| path 带 query `?x=1` | `400` | 400 ✅ |
| 缺失子协议 | `400`（`stage=subprotocol`） | 400 ✅ |
| 错误子协议 `brewphase.remote.v2` | `400` | 400 ✅ |
| 畸形 Bearer（`Bearer nope`） | `401`（`stage=token`） | 401 ✅ |
| 形式合法但不存在的 token（`bp_dev_000…`） | `101` 后 5s `link_hello_timeout` | 不建立会话 ✅ |

---

## 9. 日志隐私检查

抽查窗口：`docker logs brewphase-cloud --since 30m`（覆盖本轮全部探针）。

| 项 | 结果 |
|---|---|
| `link_upgrade_rejected` | 9 条：`origin`×4、`subprotocol`×2、`token`×1、`query`×1、`path`×1 |
| `link_upgrade_accepted` | 8 条（对应本报告 8 次成功升级的探针） |
| `link_hello_timeout` | 2 条（两次形式合法但无有效设备的探针） |
| `host_not_allowed` | **0**（伪造 Host 未到达 Cloud，见 §6） |
| 敏感模式命中 | `bp_dev_` = 0｜`Bearer ` = 0｜`Authorization` = 0｜`Origin` = 0 |
| 字段粒度 | 只记录阶段枚举与布尔判断，未出现 Host / Origin 原文、token、签名载荷 |

判定：**PASS（限于本轮窗口）**。真实设备流量下的日志仍待 Phase 4.2-R 复核。

---

## 10. 代码级回归

| 套件 | 命令 | 结果 |
|---|---|---|
| Desktop Remote（握手 / 服务 / 策略） | `npx vitest run tests/integration/remote-handshake.test.ts tests/integration/remote-service.test.ts tests/unit/remote-policy.test.ts` | **3 文件 / 89 用例全部 PASS**（12.76s；handshake 21、policy 18、service 50） |
| Cloud 链路（allowed-origins / nonce-store / link-server） | `npx vitest run tests/link/…` | **NOT RUN**：`[global-setup] cannot reach test PostgreSQL at 127.0.0.1:54329`（ECONNREFUSED）；本机 Docker daemon 未运行，无法起测试库 |

补充证据：`ef0df5dc` 相对 `806db69d` 为**纯文档变更**（仅两份报告），`cloud/src`、`cloud/tests` 零改动；
`806db69d` 的 Cloud CI run `47737851478` 为 success（真实 PG 全量测试）。这是**CI 证据**，不等同于本次本地执行。

未修改任何测试、未新增 skip/only、未调整断言。

---

## 11. NOT VERIFIED 清单（不得当作已通过）

1. 真实 Electron `net.WebSocket` 的连接与请求头（WSS-01/02 的客户端侧）。
2. 真实 hello 签名、nonce、时间偏差、版本协商（WSS-03）。
3. `hello_ok` 内容与 Desktop 上下文安装（WSS-04）。
4. 心跳 20s × ≥4 拍与 `last_seen_at` 更新（WSS-05）。
5. `connection_count` 0 → 1（WSS-06）。
6. 断线重连与 connection_id 更新（WSS-07）。
7. 正常断开清理 1 → 0（WSS-08）。
8. 真实连接期间日志与稳定性（WSS-09）。
9. 密码学负例：签名错误 / nonce 重放 / 时间超限 / 版本无交集（需已注册测试设备）。
10. Cloud 镜像对应的源码提交号（镜像无 revision 标签，仅间接证据）。
11. Cloud 本地链路测试未执行（环境缺 PG）。

---

## 12. 风险变化（P0–P3）

### P0

**0 项。**

### P1（发布前必须关闭）

| # | 风险 | 变化 |
|---|---|---|
| P1-1 | 真实 WSS 9 项未验收 | **仍未关闭**；本阶段 0/9 按真机标准通过，且 N1 未达预期 |
| P1-2 | 真实 ChatGPT OAuth / 8 工具未验收 | 无变化（Phase 4.3） |
| P1-3 | 备份 / 恢复未演练 | 无变化（Phase 4.4） |
| P1-4 | Staging 环境未配置 | **状态有变**：服务器已就绪（4.1 R1），但**测试账号 + 已配对设备**仍缺失，4.2 继续受阻 |

### P2（重要但可接受）

| # | 风险 | 变化 |
|---|---|---|
| P2-1 | AS 元数据未声明 CIMD | 无变化（4.3 决策） |
| P2-2 | 单副本无运行时互斥 | 无变化 |
| P2-3 | `redact()` 只按 key 脱敏 | 无变化（日志抽查未触发字符串值场景） |
| P2-4 | Desktop 无 per-commit CI | 无变化 |
| P2-5 | 无 PITR | 无变化 |
| P2-6 | `/ready` 公开 `instance_id` / `connection_count` | 无变化；本次实测再次确认字段公开 |
| **P2-7（新增）** | **Caddy 对未知 Host 返回空 `200`**：请求不到 Cloud、无 `Via` 头；Cloud `host_not_allowed` 分支在公网不可达，Host 伪造尝试零日志 | 影响：N1 验收不通过、缺少探测可见性；无数据泄露或越权。建议：给 Caddy 加默认站点返回 `421/444`，或在 Cloud 前保留可观测的拒绝日志；修复前 N1 保持 FAIL |

### P3

P3-1（Provider 回调手工登记）、P3-2（smoke 不含 WSS）、P3-3（`auth_events.detail` jsonb）均无变化。

---

## 13. 结论

**`BLOCKED`**。

- 不是 `FAILED`：没有发生「真实握手或心跳失败」——这两件事根本没发生。
- 不是 `PASSED WITH CONDITIONS`：9 项核心验收 0 项按真机标准完成，不满足「核心链路通过」的前提。
- 服务器侧已完全就绪（指纹、镜像、容器、DB、TLS、health/ready 全部 PASS），负例与日志证据也拿到了；
  唯一缺口是**没有可用的真实测试设备**（无测试账号、`mcp_devices=0`、本机无配对记录）。

**P1-1 不关闭**；即使补齐设备，N1 仍需先解决 P2-7 或正式修订验收标准。

### 解除阻断所需条件

1. 一个 **Staging 专用测试账号**（可与现有 2 个用户区分，明确标注为测试用途）。
2. 通过真实 UI 完成设备注册 + 人工确认 + 领取 token（本阶段禁止 SQL 造设备）。
3. 该设备保持 `active`，供后续 4.3 复用。
4. 建议同时决定 P2-7 的处理方式（Caddy 默认站点 421/444，或修订 N1 预期并保留等价观测手段）。

---

## 14. 实际执行命令与退出码

```bash
# —— 目标指纹（只读 SSH）——
ssh root@188.239.18.35 'hostname; docker ps …; docker inspect --format "{{.Image}}" brewphase-cloud'
# → hcss-ecs-11f8；三容器 healthy；sha256:57b8590a2fb4…

ssh root@188.239.18.35 'docker exec brewphase-db psql … select counts'
# → 2|3|0|0|7

ssh root@188.239.18.35 'docker logs brewphase-cloud --since 30m | grep -oE "link_[a-z_]+" | sort | uniq -c'
# → rejected 9 / accepted 8 / hello_timeout 2；host_not_allowed=0

# —— 边缘检查（无凭据）——
dig +short A api.phase.commitbrew.com            # → 188.239.18.35
curl -sS https://api.phase.commitbrew.com/health # → 200 ok
curl -sS https://api.phase.commitbrew.com/ready  # → 200 ready, connection_count=0
openssl s_client … | openssl x509 -noout -subject -issuer -dates
# → CN=api.phase.commitbrew.com, Let's Encrypt YE2, 2026-11-22 → 2027-02-20
curl -sS -o /dev/null -w '%{http_code}' http://api.phase.commitbrew.com/health   # → 308

# —— WSS 负例（Node ws / 原生 TLS，共 19 次升级尝试 + 少量只读 GET，限频 350ms）——
#    账目核对：17 次到达 Cloud（8 accepted + 9 rejected），2 次被 Caddy 以空 200 拦下（伪造 Host）
node /tmp/wss_probe.mjs     # → 403×4(origin)、400×2(subprotocol)、401(token)、400(query)、404(path)、101×2
node /tmp/host_probe.mjs    # → 合法 Host 101；evil Host 200（Caddy）；合法 Host+XFH 101
node /tmp/close_probe.mjs   # → 101 后无 close（5s hello 超时，Cloud 记 link_hello_timeout）

# —— 代码级回归 ——
cd Desktop && npx vitest run tests/integration/remote-handshake.test.ts \
  tests/integration/remote-service.test.ts tests/unit/remote-policy.test.ts
# → 3 files / 89 tests passed, 12.76s
cd cloud && npx vitest run tests/link/allowed-origins.test.ts
# → exit 1: [global-setup] cannot reach test PostgreSQL at 127.0.0.1:54329
```

**未执行**：任何 `docker compose` 变更、Migration、DNS/TLS 修改、设备 SQL 写入、私钥导出、
重启服务器、删除设备、修改 Grant/Token 生命周期。
