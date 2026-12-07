# Phase 4.2-R — Staging Host Hardening & Test Device Provisioning 报告

> 仓库：`banmu123/BrewPhase`｜工作分支：`ops/remote-mcp-phase-4-2r-host-hardening`
> 基线：`21166bec9d800d224683eab12d061cfed584eb16`（Phase 4.2）
> 报告日期：2026-12-07｜时区：Asia/Shanghai（GMT+8）

---

## 0. 结论

**结果 B：`HOST HARDENING PASSED + IDENTITY BLOCKED`**

| 项 | 结果 |
|---|---|
| Caddy `strict_sni_host` 支持性 | **支持**（v2.11.9，`caddy validate` 通过） |
| 配置 / CI | **PASS**（代码提交 `968698c3`；CI run `47757204344` 全绿，含两条 Caddy 断言） |
| Staging 部署 | **PASS**（Caddyfile 备份 → validate → graceful reload，退出码 0） |
| N1 Host | **PASS**：正确 Host `101`；伪造 Host `421`×2；合法 Host + 伪造 XFH `101` |
| N2 Origin | **PASS**：4/4 恶意 Origin `403`；正常 Origin 允许；无 Origin 不绕过认证 |
| 日志 | PASS：`host_not_allowed=0`、敏感模式 0 命中、Caddy 无 error |
| 测试身份 / 设备 | **BLOCKED**：无 Staging 测试账号，`mcp_devices` 仍为 0 |
| WSS 真机 9 项 | **0/9**（仍无设备） |
| P1-1 | **未关闭** |
| 风险计数 | **P0 = 0｜P1 = 4｜P2 = 7｜P3 = 3** |

---

## 1. Git 基线

```
git fetch --prune origin
git rev-parse HEAD  → 21166bec9d800d224683eab12d061cfed584eb16
git status --short  → 空
git checkout -b ops/remote-mcp-phase-4-2r-host-hardening \
  origin/ops/remote-mcp-phase-4-2-wss-device-acceptance
```

本阶段提交（先后）：

| # | 提交 | 内容 |
|---|---|---|
| 1 | `968698c3` `fix(deploy): enforce strict SNI host matching at Caddy edge` | `cloud/deploy/Caddyfile` + `.github/workflows/cloud-ci.yml` |
| 2 | `706b20ca` `docs(deploy): document 421 for host/SNI mismatch after edge hardening` | `cloud/deploy/README.md`（421 语义与检查清单） |
| 3 | 本报告 | docs-only |

---

## 2. Staging 指纹（只读 SSH）

| 项 | 实测 | 与基线 |
|---|---|---|
| hostname | `hcss-ecs-11f8` | ✅ |
| DNS | `188.239.18.35` | ✅ |
| Cloud 镜像 | `sha256:57b8590a2fb4590141c9f348caa44e8de088d1bb87d14170051aeffd043d62f7` | ✅ |
| 容器 | caddy / cloud / db 全 healthy（caddy 与 cloud Up 56 min） | ✅ |
| 部署目录 | `/opt/brewphase-repo`，`git rev-parse --short HEAD` = `1118f05` | ✅ 与报告一致 |
| Migration | 7 | ✅ |
| `/health` / `/ready` | 200 / 200，`instance_id=gw_bc2ccc57`，`connection_count=0` | ✅ |

> **镜像来源源码归属：分层陈述，不得合并**（Phase 4.2-R2A 修正）。
>
> | 事实层 | 状态 | 证据 |
> |---|---|---|
> | 部署目录 Git HEAD | **已验证** | `git -C /opt/brewphase-repo rev-parse --short HEAD` = `1118f05` |
> | 运行镜像 SHA256 | **已验证** | `docker inspect` = `sha256:57b8590a…d62f7` |
> | 镜像由该 commit 构建 | **NOT VERIFIED** | 无构建记录、无 provenance attestation、无镜像内 revision 标签 |
>
> 三者是三条独立事实：**目录 HEAD 相等不等于镜像由它构建**。部署目录可能被后续
> checkout 覆盖而容器仍在跑旧镜像，也可能镜像来自 CI 缓存或另一台机器。
> 本阶段未找到任何构建凭证（镜像 `Config.Labels` 无 `org.opencontainers.image.revision`
> 等来源标签），因此**该项保持 NOT VERIFIED，不予关闭**。要关闭它需要：镜像构建时
> 写入 revision 标签，或保留带 commit SHA 的构建日志 / attestation。

---

## 3. Caddy 版本与配置支持性

| 项 | 值 |
|---|---|
| 运行镜像 | `caddy:2-alpine` |
| 实际版本 | **v2.11.9**（`caddy version`） |
| `strict_sni_host` | **支持**，`caddy validate` 通过 |
| 挂载 | `/opt/brewphase-repo/cloud/deploy/Caddyfile → /etc/caddy/Caddyfile`（容器内只读） |

修复前问题复述（4.2 实测）：未知 Host 的 TLS 请求由 Caddy 返回**空 `200`**（`Content-Length: 0`、无 `Via`），
请求未到 Cloud，`host_not_allowed` 计数为 0。

---

## 4. 修复内容

### 4.1 `cloud/deploy/Caddyfile`

在既有全局 `servers` 块内、`timeouts` **之后**增加一行：

```caddy
servers {
    timeouts {
        read_header 30s
        idle 10m
    }
    strict_sni_host on
}
```

- 保留原邮件配置、两个超时参数与站点块结构，未新增默认站点、未加泛域名代理。
- 注释里写明：421 是边缘拒绝，与 Cloud 的 `host_not_allowed`（403）是两层，排障不得混用。

### 4.2 CI 断言（`.github/workflows/cloud-ci.yml`）

在原有「Caddyfile validates…」步骤之后新增一条（不复制第二套验证逻辑）：

- `strict_sni_host on` 必须存在；
- `read_header 30s` / `idle 10m` 不得丢失；
- **不得**启用 Caddy 访问日志（避免把 `?code=` / Authorization 写进磁盘）。

### 4.3 README

`cloud/deploy/README.md` §12 的 Host 负例从「期望 403」改为「期望 421」，并解释两层拒绝的区别；
§16 自查清单同步更新。

---

## 5. CI 结果（两次，如实记录）

| Run | Commit | 结果 | 说明 |
|---|---|---|---|
| `47754580531` | `968698c3` | **failure** | 失败在 `Typecheck · Lint · Test · Build` 的 **Test (real PostgreSQL)** 步骤；docker 作业被 skip |
| `47757204344` | `706b20ca` | **success** | 两个作业全绿；Caddy 步骤 13（validate）、14（加固断言）、15（缺变量负例）全 success |

**关于第一次失败**：

- 该 run 的 job 日志需要仓库 admin 权限，API 返回 `403 Must have admin rights`，**未能取得失败测试名**；
- 本地用同一 commit 跑完整 Cloud 套件：**89 文件 / 1805 用例全部通过**（`pnpm test`，exit 0，130s），
  且该 commit 对 `cloud/src`、`cloud/tests` **零改动**（只改 Caddyfile 与 workflow）；
- **`FIRST CI FAILURE ROOT CAUSE: UNKNOWN`**（Phase 4.2-R2A 定稿口径）。

  不得把它称为「已确认的 CI 环境故障」，也不得称为「偶发测试失败」。理由：失败用例名
  未取得，失败断言与堆栈未取得，runner 侧资源状态未取得。本地同 commit 全绿只能说明
  「该 commit 的代码在本地环境可通过」，**不能反推** CI 失败的原因归属（可能是环境、
  可能是未覆盖的时序、也可能是本地无法复现的并发缺陷）。三项均为空白，结论只能是
  `UNKNOWN`。

  另需分清：**「后续 run 成功」不构成对前一次失败的解释**。`47757204344` 只增加了一处
  README 文档改动，若失败属真实缺陷，它本应复现；它没有复现，只能说明该失败不具备
  确定性复现条件，不能说明原因已知。

部署依据的是 run `47757204344` 的 success：其树包含同一份 Caddyfile 修复，仅额外多一处 README 文档改动。

---

## 6. Phase 4.2 报告历史修正（对应任务书 §9）

| # | 原问题 | 修正 |
|---|---|---|
| 1 | N2 摘要写「5/5」，而 §7 列了 6 条场景 | 改为「**4/4 恶意 Origin 拒绝；正常 Origin 允许；无 Origin 不绕过认证**」——正常与无 Origin 不是「拒绝」，不能计入 5/5 |
| 2 | 探针账目 | 复核：**19 次升级尝试 = 17 次到达 Cloud（8 accepted + 9 rejected）+ 2 次被 Caddy 以空 200 拦下**，与日志逐项吻合；4.2 报告 §14 的数字无误，但当时未写清「2 次被 Caddy 拦截」的归属，现已在新报告口径中固定 |
| 3 | 三类结果混写 | 拆开记录：正常 Origin（进入握手）/ 四个恶意 Origin（403）/ 无 Origin（可升级但 5s hello 超时，不构成认证） |
| 4 | 421 与 403 混同 | 4.2R 起严格区分：**421 = Caddy SNI/Host 不匹配**；**403 = Cloud `origin_not_allowed` / `host_not_allowed`** |
| 5 | 101 与认证成功混同 | 101 只代表 Upgrade 完成；无有效设备凭据时 5s 后 `link_hello_timeout`，**不是**认证成功 |
| 6 | WSS-01～09 | 重新标记：0/9 按真机标准；WSS-01/02 仅边缘探针，其余 BLOCKED |
| 7 | P1 状态 | P1-1 / P1-2 / P1-3 均**未关闭**，本阶段不做任何关闭动作 |

`REMOTE_MCP_PHASE_4_2_WSS_DEVICE_ACCEPTANCE_REPORT.md` 已同步修正 N2 摘要并加修订声明（仅状态与计数，不改写过程）。

---

## 7. Staging 部署记录

| 步骤 | 命令 / 结果 |
|---|---|
| 备份 | `cp -p … /opt/brewphase/backups/Caddyfile.20261207T133912`，`chmod 600`；SHA256 `8b2eb1e72cabfd56f00ed07476bcbde13d9826adb2c6956a8e100570b814baeb` |
| 写入 | `/opt/brewphase-repo/cloud/deploy/Caddyfile`，新 SHA256 `e7237edc992950662b413480941973eefb5687a6352878c6f7f213adeb277872` |
| 格式 | `caddy fmt` 与源文件逐字节一致（容器内 `diff -q` → IDENTICAL） |
| 校验 | `caddy validate --config /etc/caddy/Caddyfile` → **exit 0**，日志含 `Valid configuration` |
| 加载 | `caddy reload --config /etc/caddy/Caddyfile` → **exit 0**（`using config from file` → `adapted config to JSON`） |
| 回滚方案 | 备份文件已在位；如需回滚：覆盖回原文件后再次 `caddy reload`（未使用） |
| 服务状态 | 三容器 healthy；`/health` 200；`/ready` 200（`connection_count=0`） |
| Caddy 错误日志 | 5 分钟内 `error` / `panic` 计数 = **0** |

未执行：重建 Cloud 镜像、重启 Cloud/PG、Migration、改 DNS、改 OAuth Client、`compose down`。

---

## 8. N1 Host 复测（修复后）

固定 SNI = `api.phase.commitbrew.com`：

| HTTP Host | 额外头 | 实测 | 预期 |
|---|---|---|---|
| `api.phase.commitbrew.com` | — | `101 Switching Protocols` | 进入 Cloud ✅ |
| `evil.example.com` | — | **`421 Misdirected Request`** | 421 ✅ |
| `evil` | — | **`421 Misdirected Request`** | 421 ✅ |
| `api.phase.commitbrew.com` | `X-Forwarded-Host: evil.example.com` | `101`（与基线一致） | 不被 XFH 影响 ✅ |

Cloud 日志 `host_not_allowed` = **0**：421 在边缘完成，未进入应用——**这正是预期**，且不得记成 Cloud 的拒绝。

---

## 9. N2 Origin 复测（修复后）

| Origin | 实测 |
|---|---|
| `https://api.phase.commitbrew.com` | `101`（进入握手） |
| `https://evil.example.com` | `403`（`stage=origin`） |
| `https://api.phase.commitbrew.com.evil.example.com` | `403` |
| `https://api.phase.commitbrew.com:8443` | `403` |
| `http://api.phase.commitbrew.com` | `403` |
| 不带 Origin | `101` → 5s `link_hello_timeout`（不绕过设备认证） |

HTTP CORS 未扩大：`/health` 带恶意 Origin 时无 `Access-Control-*` 响应头。

---

## 10. 其他协议边界（回归）

错误 path `404`；带 query `400`；缺子协议 `400`；错子协议 `400`；畸形 Bearer `401`；
形式合法但不存在的 token → `101` 后 5s 超时。全部与 4.2 一致，未退化。

---

## 11. 日志复核（reload 后 10 分钟窗口）

| 项 | 值 |
|---|---|
| `link_upgrade_accepted` | 4 |
| `link_upgrade_rejected` | 9（origin×4、subprotocol×2、token×1、query×1、path×1） |
| `link_hello_timeout` | 0（本轮未等待到 5s 即断开） |
| `host_not_allowed` | 0（421 在边缘） |
| 敏感模式 | `bp_dev_`=0、`Bearer `=0、`Authorization`=0、`Origin`=0 |
| Caddy error/panic | 0 |

账目自洽：本轮 15 次升级尝试 = 13 次到 Cloud（4 accepted + 9 rejected）+ 2 次 421 边缘拒绝。

---

## 12. 测试身份与设备准备：**BLOCKED**

### 12.1 现状

| 项 | 值 |
|---|---|
| Staging 用户 | `users=2`（不能默认当测试账号） |
| `auth_sessions` | 3 |
| `mcp_devices` / `mcp_grants` | **0 / 0**（配对前后均未变） |
| Desktop 安装版 | `/Applications/BrewPhase.app` **0.2.5**（与 `Desktop/package.json` 一致）。**组件存在 ≠ 界面可用**（Phase 4.2-R2B 修正）：`RemoteAccessPanel.tsx` 在仓库里，但 `feature-visibility.ts:23-24` 把 `REMOTE_ACCESS_VISIBLE` 与 `CLOUD_ACCOUNT_VISIBLE` 都硬编码为 `false`（编译期常量，无 env 覆盖）→ 已安装 0.2.5 的**登录入口与配对入口在 UI 上不可达**，只能显示保底安全面板 |
| 本机 userData | 存在，但**没有 `remote/`**（从未配对） |

### 12.2 为什么没有继续配对

1. **没有 Staging 专用测试账号**。登录必须走 Google / GitHub 的第三方页面，需要真实凭据；
   本阶段不得使用现有两位用户的会话，也无法自行创建第三方账号。
2. **Provider 归属未验证**：无法在不登录的前提下证明当前 `GOOGLE_/GITHUB_CLIENT_*` 属于 Staging
   → 标记 **`STAGING OAUTH PROVIDER NOT VERIFIED`**。未修改任何 Provider 配置。
3. **配对会写入真实用户 profile**：未确认隔离前不应把设备凭据写进本机现有 BrewPhase 数据目录。

### 12.3 userData 隔离：Electron 探针 ≠ BrewPhase 行为（Phase 4.2-R2B 修正）

用独立探针 App（非 BrewPhase）在 Electron **24.22.2** 上实测：

| 启动方式 | `app.getPath('userData')` |
|---|---|
| 默认 | `/Users/banmu/Library/Application Support/udprobe` |
| `--user-data-dir=/tmp/udprobe-profile` | `/private/tmp/udprobe-profile` |

**这个结论只对裸 Electron 成立，不能搬到 BrewPhase 上。** BrewPhase 的隔离参数是环境变量：

- `index.ts:188-196`：`resolveUserDataDir(appData, isPackaged, process.env.BREWPHASE_USER_DATA_DIR)` → 命中即 `app.setPath('userData', …)`，且发生在 `requestSingleInstanceLock()` **之前**（实例锁一并隔离）；
- `data-location.ts:44`：`activeDataDir()` 优先读同一个变量；
- `paths.ts`：打包版默认目录是 `~/Library/Application Support/BrewPhase`（`PACKAGED_USER_DATA_NAME`），不是 `brewphase-desktop`。

正确启动方式：

```bash
mkdir -p "$HOME/Library/Application Support/BrewPhase-staging-4.2r2b"
chmod 700 "$HOME/Library/Application Support/BrewPhase-staging-4.2r2b"

env -u ELECTRON_RUN_AS_NODE \
  BREWPHASE_CLOUD_BASE_URL=https://api.phase.commitbrew.com \
  BREWPHASE_USER_DATA_DIR="$HOME/Library/Application Support/BrewPhase-staging-4.2r2b" \
  <测试App>/Contents/MacOS/BrewPhase
```

（本机 shell 环境里存在 `ELECTRON_RUN_AS_NODE=1`，直接启动会把 Electron 当 Node 跑，必须先 unset。）

判定依据只能是真实启动日志 `[boot] main module loaded (userData=…, packaged=true)`，不能靠「传了参数就以为隔离了」。

### 12.4 需要人工完成的最小步骤

1. 用**独立的 Google/GitHub 测试身份**登录 Staging。预期独立 Staging 测试用户会使用户数增加；**最终用户数量以真实 OAuth 登录后的数据库只读查询为准**，本报告不预设具体数值。
2. 确认 Provider 控制台四条回调均指向 `https://api.phase.commitbrew.com`（Desktop 两条 + MCP 两条）。
3. 用上面的 `BREWPHASE_USER_DATA_DIR` 启动**测试构建版**（0.2.5 的入口被 flag 关闭，不能用它配对），设置 → 远程访问 → 开启 → 发起设备注册。
4. 在浏览器完成确认码；等待 Desktop 领取 `device_token` 并建立 WSS。
5. 只回传非敏感结果：`mcp_devices` 是否 +1、状态是否 `active`、`/ready` 的 `connection_count`。

---

## 13. WSS 真机 9 项

仍为 **0/9**（无设备）。WSS-01/02 的边缘行为已复测（101 / 421 / 403），但**不是** Electron 真机证据。

---

## 14. 风险变化

### P0

**0 项。**

### P1（未关闭，均无变化）

- P1-1 真实 WSS 9 项：未关闭（仍无设备）。
- P1-2 真实 ChatGPT：未关闭（Phase 4.3）。
- P1-3 备份恢复演练：未关闭（Phase 4.4）。
- P1-4 Staging 环境：服务器与 Host 加固已就绪；**仍缺测试身份**，故仍未关闭。

### P2（7 项，其中 P2-7 拆分）

| # | 状态 |
|---|---|
| P2-1 CIMD 元数据 | 无变化 |
| P2-2 单副本无运行时互斥 | 无变化 |
| P2-3 `redact()` 只按 key | 无变化 |
| P2-4 Desktop 无 per-commit CI | 无变化 |
| P2-5 无 PITR | 无变化 |
| P2-6 `/ready` 公开字段 | 无变化 |
| P2-7 | **拆分为两项**：<br>**a) 已修复**：Host/SNI 不匹配不再返回空 200，改为 421（实测）；<br>**b) 残余**：边缘拒绝没有应用侧日志/告警（Caddy 默认不记访问日志，刻意不开启以免记录 `?code=`）。需要可观测性时，只能加**不含 query / header** 的计数型指标，不得开全量访问日志 |

### P3

P3-1 / P3-2 / P3-3 无变化。

---

## 15. 结论与下一步

**`HOST HARDENING PASSED + IDENTITY BLOCKED`**。

- Caddy 侧修复、CI、Staging 部署、N1/N2 复测全部完成，P2-7a 关闭、P2-7b 作为残余风险保留。
- 真实设备验收仍缺**测试身份**这一项，因此 **P1-1 不关闭**，Phase 4.2 不能判通过。
- 不进入 Phase 4.3；Phase 4.3 必须另行执行，且依赖同一台已配对设备。

**下一步（4.2-R2）**：按 §12.4 完成测试账号 + 配对 → 复跑 WSS-01～09 与密码学负例 → 再决定 P1-1。
