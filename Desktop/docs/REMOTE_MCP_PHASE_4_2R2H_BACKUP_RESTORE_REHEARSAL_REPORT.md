# Phase 4.2-R2H — Staging 备份与恢复可恢复性演练

> 性质：**只读审查 + 隔离恢复演练**。未对 Staging 执行任何 DROP / TRUNCATE / DELETE / INSERT / UPDATE，未覆盖或替换 Staging 数据库，未修改生产配置与 Provider，未请求 `/oauth/authorize`，未创建用户 / 设备 / Grant / OAuth Transaction，未访问正式版 `credentials.json` 或 Keychain，未把任何 Token / Secret / 数据库口令写入本报告，未把任何 dump 或用户数据提交到 Git。
>
> 一句话结论：**Cloud 数据库备份 → 隔离容器恢复 → 逐项校验，全部通过**，判定 `BACKUP_RESTORE_PASS`（范围＝P1-3 原始定义：Cloud 数据库）。同时查出三个必须记录的运维缺口：备份**未加密**、**无异地副本**、**配置与签名密钥不在备份内**。

---

## 1. Git

| 项 | 值 |
|---|---|
| 仓库 | `banmu123/BrewPhase` |
| 基线 SHA | `5561f4732008b7492e230bed311c24d9b3e33ddb` |
| 基线分支 | `ops/remote-mcp-phase-4-2r2g-safestorage-persistence` |
| 本阶段分支 | `ops/remote-mcp-phase-4-2r2h-backup-restore-rehearsal` |
| 从基线创建 | 是 |
| 变更范围 | 仅 `Desktop/docs/`（本报告） |
| 产品代码 / 配置改动 | **无** |
| 合并 main / force push | **无** |

## 2. P1-3 的原始范围（先定范围，再谈通过）

`Desktop/docs/REMOTE_MCP_PHASE_4_0_RELEASE_READINESS_AUDIT.md:341` 对 P1-3 的定义是：

> 备份 / 恢复未演练 —— 数据损坏时无 RTO/RPO 证据；恢复命令写错即不可逆。
> 关闭条件：**Staging 上线前完成一次「备份 → 恢复到临时库 → 校验行数」**。

因此本阶段把 P1-3 的验收范围明确限定为 **A. Cloud 数据库**。其余数据面（配置与 Secret、Desktop 本地数据、Keychain）单独记录为**未覆盖**，不并入本次 PASS（见 §8）。

## 3. 备份资产清单（按实际代码与部署配置调查）

| 数据资产 | 实际位置 | 类型 | 当前备份方式 | 是否本轮恢复测试 |
|---|---|---|---|---|
| **Cloud 数据库** | Staging 主机 `hcss-ecs-11f8`，容器 `brewphase-db`，命名卷 `brewphase_pgdata` | PostgreSQL 16.16 | **有**：cron 每日 03:15 执行 `/opt/brewphase/backup.sh`（`pg_dump \| gzip -9`，保留 14 天） | **是（本轮已实测恢复）** |
| Cloud 对象存储 / 附件 | **不存在** | — | — | 不适用 |
| Cloud 配置（env） | `/opt/brewphase/cloud/deploy/.env.production`（权限 600） | 环境变量 / Secret | **无备份** | 否（缺口，见 §8） |
| OAuth Provider 配置 | Google / GitHub 控制台（外部） | Client 配置 | 不在本项目备份范围 | 仅记录恢复方式 |
| Session / 签名密钥 | 同上 `.env.production`（`JWT_SIGNING_KEY` 等） | Secret | **无备份** | 否（缺口） |
| Caddy 证书卷 | `brewphase_caddy_data` | 文件 | 无（ACME 可自动重签） | 否 |
| Desktop SQLite | 用户 `userData`（或 `data-location.json` 指定目录） | SQLite | 无系统级备份 | 否（独立范围） |
| Desktop WAL / SHM | 同上 | 数据库侧文件 | 无 | 否 |
| Desktop 附件 | `media/`（随数据目录） | 文件 | 无 | 否 |
| Desktop 设备私钥 / 同步身份 | `userData` 下 `sync-key.pem` / `sync-cert.pem` | 私钥 | 无 | 否（不得导出） |
| Keychain | macOS 用户钥匙串 | 系统密钥 | 不纳入数据库备份 | 否（单独记录边界） |

### 3.1 十个必答问题

| # | 问题 | 实测答案 |
|---|---|---|
| 1 | 数据库引擎与版本 | **PostgreSQL 16.16**（`postgres:16-alpine`，`x86_64-pc-linux-musl`） |
| 2 | 运行基础设施 | 单台 VPS，Docker Compose（项目名 `brewphase`），Caddy → cloud → db |
| 3 | 是否有自动备份 | **有**：`crontab` 中 `15 3 * * * /opt/brewphase/backup.sh` |
| 4 | 由谁执行 | 系统 cron（root） |
| 5 | 备份存放位置 | `/opt/brewphase/backups/`（同一台机器、同一块盘） |
| 6 | 是否加密 | **否**：`pg_dump \| gzip -9`，明文 gzip；目录 700 / 文件 600 仅做权限控制 |
| 7 | 是否已有恢复步骤 | 有文档（`cloud/deploy/README.md` §14），**但此前无任何执行记录**——这正是 P1-3 的由来 |
| 8 | Migration 能否恢复后核对 | 能：`drizzle.__drizzle_migrations` 随 dump 一并恢复，本轮已比对 |
| 9 | 是否存在 DB 之外的持久化数据 | Cloud 侧**没有对象存储**；除 `pgdata` 外只有 Caddy 证书卷（可重签） |
| 10 | 服务恢复是否依赖额外密钥 | **是**：`.env.production` 的 20 个键，含 `JWT_SIGNING_KEY` / `JWT_SIGNING_KEY_PREVIOUS` / `SESSION_TOKEN_PEPPER` / `MCP_BROWSER_SESSION_KEY` / 双 Provider Secret |

## 4. 备份架构（真实拓扑，不含猜测）

```
宿主机 hcss-ecs-11f8
├── cron 03:15  →  /opt/brewphase/backup.sh
│     └─ docker compose -f …/compose.yaml exec -T db \
│          pg_dump -U brewphase -d brewphase_cloud --no-owner --no-privileges | gzip -9
│             → /opt/brewphase/backups/brewphase-<STAMP>.sql.gz  (600, KEEP_DAYS=14)
├── caddy   (80/443, TLS 终结)
├── cloud   (3000, 不发布端口)
└── db      (5432, 只挂 internal 网络, 命名卷 brewphase_pgdata)
```

脚本自带两道自检：`[ -s "$OUT" ]`（非空）+ `gzip -t`（可解压），任一失败即删除产物并 `exit 1`。

运行状况：`/var/log/brewphase-backup.log` 中 `fail|error` 计数 **0**；最近 10 天每日成功；今日产物存在。

## 5. 备份结果

本轮**没有运行 `backup.sh`**（避免在服务器上新增产物），而是直接取用**该机制今天刚生成的真实产物**——这样验证的是生产备份链路本身，而不是我临时拼的命令。

| 项目 | 记录 |
|---|---|
| 来源环境 | Staging（`hcss-ecs-11f8` / `brewphase_cloud`） |
| 数据库引擎与版本 | PostgreSQL 16.16 |
| 备份机制 | 现有 cron 脚本 `backup.sh`（`pg_dump --no-owner --no-privileges \| gzip -9`） |
| 产物 | `brewphase-20261208-031501.sql.gz` |
| 生成时间 | `2026-12-08 03:15:01 CST`（cron 自动） |
| 大小 | **5,269 B** |
| SHA256（源端） | `589d4fcb0b5ae14543f0fbfa6f0032df01e99b3aab92be075fd05ae7037001af` |
| SHA256（传输后本地） | **同上，逐字节一致** |
| 权限 | `-rw-------`（0600），属主 root |
| 静态加密（现有机制） | **FAIL**：明文 gzip，无加密 |
| 归档完整性 | **PASS**：`gzip -t` 通过，含 14 条 `CREATE TABLE`（13 张业务表 + drizzle migration 表） |
| Schema 版本 | `public` 13 表 / 40 索引 / 11 外键 / 1 序列 / 扩展仅 `plpgsql` |
| Migration 版本 | `drizzle.__drizzle_migrations` 7 条，最大 id 7 |
| 原始数据库是否被写入 | **否**（见 §7.1 内容级证据） |

### 5.1 传输与本地加密（辅助措施，不等于正式机制）

- 传输走 SSH（加密信道），落地目录 `~/brewphase-r2h-rehearsal`，`umask 077` + 目录 0700。
- 由于**本机 FileVault 处于关闭状态**，为了让「备份文件静态加密」这一项在本轮成立，额外施加了 `openssl enc -aes-256-cbc -pbkdf2 -iter 200000`，密钥文件 0600、与密文分离存放。
- 解密往返验证：`decrypt(cipher) | sha256` = `589d4fcb…01af`，**与源端哈希完全相同** → 加密可逆、恢复路径成立。
- 过程瑕疵如实记录：密文首次写入时受默认 umask 影响为 `644`，随即 `chmod 600` 修正并复核。
- 演练结束后明文、密文、密钥**全部删除**（见 §9）。

## 6. 恢复结果

| 项目 | 记录 |
|---|---|
| 恢复目标 | 本机 Docker 容器 `r2h-restore-pg`，镜像 `postgres:16-alpine`（与源端同版本） |
| 隔离方式 | **`--network none`**（无入站、无出站）+ **不发布端口**（`PortBindings` 为空）+ **不挂任何宿主目录**（`Binds` 为空） |
| 与 Staging 的关系 | 不同主机、不同实例、不同卷，**无任何网络路径** |
| 容器就绪 | 2 s（`pg_isready` 通过） |
| 恢复命令 | `解密 → gunzip → docker exec -i psql -v ON_ERROR_STOP=1` |
| 恢复退出码 | **0** |
| 恢复耗时 | **< 1 s**（8.5 MB 逻辑库） |
| 错误 / 警告 | 输出 10 行，`error` / `fatal` 计数 **0**；仅 `set_config` / `setval` 回显 |
| 是否触达外部 | 否：无 Provider 调用、无 Webhook、无邮件、无 MCP 客户端 |

### 6.1 恢复后逐项校验（与源端逐表比对）

| 校验项 | 源端 | 恢复端 | 结果 |
|---|---|---|---|
| 业务表数量 | 13 | 13 | 一致 |
| 全部表（含 drizzle）逐表行数 | 14 项 | 14 项 | **逐项一致** |
| 索引数量 | 40 | 40 | 一致 |
| 外键数量 | 11 | 11 | 一致 |
| 外键是否全部已校验 | `fk_not_valid=0` | `fk_not_valid=0` | 一致 |
| 序列 | `__drizzle_migrations_id_seq=7` | `=7` | 一致 |
| Migration 条数 / 最大 id | 7 / 7 | 7 / 7 | 一致 |
| Migration 哈希摘要 | `88eb37f9d818972ef96d36319dd9de90` | 同值 | 一致 |
| **Schema 摘要**（列/默认值/可空/索引定义/约束/触发器） | `8663e88f8905119d3d319b9f8d44c8c7` | 同值 | **一致** |
| **逐表数据摘要**（`md5(string_agg(t::text …))`） | 14 个值 | 同 14 个值 | **完全一致** |
| 外键孤儿行（auth_sessions→users、user_identities→users） | 0 / 0 | 0 / 0 | 一致 |
| 业务不变量：无身份的 users | 0 | 0 | 一致 |
| 扩展 | `plpgsql` | `plpgsql` | 一致 |

数据摘要这一项是关键：它不是「行数对得上」，而是**每张表的全部行内容排序后取 md5**，两侧 14 个摘要逐字节相同 → 内容级一致。报告中只出现摘要值，**没有任何一行用户数据、邮箱或 Token**。

## 7. RPO / RTO

| 指标 | 值 | 性质 |
|---|---|---|
| 备份频率 | 每日 1 次（03:15） | 实测配置 |
| **RPO（恢复点）** | **最长 24 小时**；本轮恢复点 = `2026-12-08 03:15:01` | 由机制推导 + 产物时间戳确认 |
| 保留期 | 14 天（`KEEP_DAYS=14`，按 mtime 轮转） | 实测脚本 |
| **RTO（实测）** | 恢复执行 **< 1 s**；含容器拉起约 **2–3 s**；含产物传输（5 KB）< 1 s | 本轮实测 |
| 正式 SLA 的 RPO / RTO | **NOT DEFINED** | 项目从未设定过 |

明确不夸大：**本轮的一次性测量不能宣布达到了任何生产 SLA**。它只能证明「在 8.5 MB 量级、同版本 PostgreSQL、本机 SSD 的目标上，恢复是可重复执行的」。数据量增长后 RTO 需要重新测量。

## 8. 数据隔离与未覆盖范围

### 8.1 隔离证据

| 项 | 结果 |
|---|---|
| Staging 原始数据是否被修改 | **否**：恢复前后**内容级摘要完全一致**（不是只看行数） |
| Staging 备份产物是否被改动 | **否**：`/opt/brewphase/backups/` 四个文件的时间戳与大小均未变 |
| 是否在服务器新增文件 / 容器 | **否**：未运行 `backup.sh`，未创建任何容器或目录 |
| 正式版数据库 | `brewphase.db` SHA256 仍为 `a60a9a6a…4108f`，未变 |
| 正式版 Keychain | **本阶段未访问**（未查询、未授权、未修改） |
| 新建用户 / 设备 / Grant | **无**：`users=2`、`user_identities=2`、`mcp_devices=0`、`mcp_grants=0` 前后一致 |
| 是否导出真实 Token | **否**：dump 未落盘留存，报告只含摘要与计数 |
| 恢复目标是否可能被线上使用 | **否**：`--network none` + 无端口 + 无挂载，且演练后立即删除 |

### 8.2 未覆盖范围（不得并入本次 PASS）

1. **配置与 Secret**：`.env.production`（20 个键，含 `JWT_SIGNING_KEY`、`SESSION_TOKEN_PEPPER`、双 Provider Secret）**不在任何备份中**。数据库恢复成功但配置丢失时，服务**无法**正确签发/校验会话，OAuth 也无法工作。
2. **Desktop 本地数据**：`brewphase.db` + WAL/SHM、`media/`、`data-location.json`、`sync-key.pem`（设备/同步私钥）、`account/credentials.json` 全部未演练。
3. **Keychain**：`credentials.json` 由 safeStorage 加密，**加密后的文件可复制，但它依赖的 Keychain 密钥不可随备份迁移**——换机/换用户后无法解密。这条不能靠备份解决。
4. **Caddy 证书卷**：未备份（ACME 可自动重签，影响可控）。
5. **卷级 tar 备份路径**（README §14 第三段）：未演练。
6. **业务可用性**：未启动恢复后的 Cloud 实例做健康检查（会需要真实 Secret，按禁止项不做）。因此「数据恢复」不等于「服务可运行」。

## 9. 清理

| 对象 | 处理 |
|---|---|
| 恢复容器 `r2h-restore-pg` | `docker stop` + `docker rm`，已确认不存在 |
| 本地演练目录 `~/brewphase-r2h-rehearsal`（明文 dump / 密文 / 密钥） | **整目录删除** |
| `/tmp` 临时 SQL 与输出 | 已删除 |
| Staging 现有备份 | **未删除、未改动** |
| Staging 现有数据库 | **未删除、未改动** |
| R2D / R2G 历史验收产物 | **未删除** |
| 正式版数据库 / Keychain | **未触碰** |
| 本机其它容器（`brewphase-cloud-*`） | 未触碰（不是我创建的） |

## 10. 风险状态

| 编号 | 状态 | 说明 |
|---|---|---|
| **P1-3 备份与恢复** | **关闭** | 范围按 4.0 原始定义（Cloud 数据库「备份 → 临时库恢复 → 校验」）。本轮在 `--network none` 隔离容器中恢复真实 cron 产物，逐表内容摘要一致、Migration/外键/序列/不变量全部对齐。**超出该范围的部分不随之关闭**（见下列新增项与 §8.2） |
| **P2-9（新增）备份体系缺口** | **新开** | ①备份未加密（明文 gzip，本机亦未开 FileVault）；②备份与数据库同机同盘，无异地/离线副本，主机级故障会同时丢失；③`.env.production` 不在备份内；④`backup.sh` 产出的 dump 不含 `--clean`，无法幂等覆盖已有库，恢复必须先建空库；⑤无恢复演练的定期机制 |
| P1-1 WSS 九项 | 未关闭 | 仍 0/9 |
| P1-2 ChatGPT OAuth / MCP 客户端 | 未关闭 | 未登录、未请求授权端点 |
| P1-4 Feature UI | 未关闭 | 测试构建 UI 已 PASS，正式版开关仍 `false` |
| P2-8 Keychain 隔离 | 保持关闭 | 仅限 R2D 身份范围 |
| P3-4 同步 safeStorage API | 保留 | 独立迁移工程 |
| P3-5 Agent GUI / GPU | 保持已解除 | 本阶段未涉及 GUI |
| Phase 4.3 | **冻结** | 未进入 |

## 11. 最终判断

```text
BACKUP_RESTORE_PASS
```

判定依据（全部为实测，非推断）：

1. 使用了**该环境真实在跑的备份机制**产出的当日产物，而非临时拼凑的命令；
2. 在**网络完全隔离**、无端口、无挂载、与 Staging 不同实例的容器内完成恢复，`ON_ERROR_STOP=1`、退出码 0；
3. 恢复后**Schema 摘要与逐表数据摘要与源端逐项相同**，Migration / 外键 / 序列 / 业务不变量全部对齐；
4. Staging 数据在备份与恢复全程**内容级未变**，备份产物未被改动。

同时必须明确：这个 PASS 只覆盖 **Cloud 数据库**。配置与 Secret、Desktop 本地数据、Keychain 的恢复能力**仍未验证**，已登记为 P2-9 与本报告 §8.2。因此**不能**据此宣称 BrewPhase 已完成整体灾难恢复能力建设。
