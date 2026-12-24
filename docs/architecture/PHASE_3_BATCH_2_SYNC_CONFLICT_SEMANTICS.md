# BrewPhase Phase 3 Batch 2 — C3 Sync Manual Position Conflict Semantics

> 实施基线：`76d819a6`（Batch 1 已推送） · 协议版本：**2（不变）** · 最新 Schema：`user_version=27`（**未新增 Migration**）
> 实现文件：`Desktop/src/main/sync/snapshot-importer.ts`、`Desktop/src/main/sync/sync-service.ts`、`Desktop/src/main/database/migration-guard.ts`
> 测试：`Desktop/tests/integration/canvas-sync-conflict.test.ts`（23 项）

## 1. 同步现状（代码实证）

- **方向**：iOS → Desktop 单向；Desktop 的 Canvas 创作与拖动只写本地 SQLite + `change_log`，不写 `sync_baseline`、不发起出站同步。
- **入口**：`POST /api/sync/apply`（`server.ts:383`）解析 JSON 后调用 `applyBatch(sqlite, batch, device.id)`；整批一个 SQLite 事务，逐条 try/catch 产出 `results[]`（`applied|skipped|conflict|failed`），iOS 按条推进自己的基线，绝不「整批 200 就全部提交」。
- **指纹**：`localFingerprint('canvasNode')` 是固定 8 字段序 SHA-256：`canvas_id, record_id, position_x, position_y, width, height, z_index, annotation`；不含 `updated_at` / `created_at`，也不含 `is_position_manual`。协议版本常量 `SYNC_PROTOCOL_VERSION = 2`。
- **基线**：`sync_baseline(entity_type, entity_id, fingerprint)` 记录 iOS 上次成功同步的**整条 8 字段指纹**。
- **原有四态**：行不存在→插入+记基线；本地指纹==来端指纹→skipped；基线==本地指纹→接受 iOS 覆盖；基线==来端指纹→冲突保留本地；其余→冲突保留本地。冲突落 `sync_conflicts`（按实体+远端指纹+操作去重），用户可在设置页裁决 `local`（写 `sync_rejected`，不改写基线）或 `remote`（`SyncService.applySingle` 同事务更新行+基线）。

原有模型的根本限制：基线只是整条哈希，不含字段级共同祖先；两端同时改不同字段时只能判「两端都改 → 冲突」，无法解释哪些字段由哪端改变。

## 2. 共同祖先反演（零新 Migration 的关键）

`inferCanvasNodeBaselineVector(local, remote, baselineFp)`：8 字段中本地与远端不同的字段数 `k ≤ 8`，枚举 `2^k ≤ 256` 个由两端字段取值构成的候选向量，用与 iOS 完全相同的 `localFingerprint('canvasNode', candidate)` 计算哈希；**唯一**匹配 `baselineFp` 的候选即为共同祖先向量。

- 这是基于确定性 SHA-256 的反演，不依赖 `updated_at`、不依赖 Snapshot 顺序、不猜测「谁最后改了位置」。
- 无唯一解（如基线被外部篡改、旧协议基线不一致）→ 返回 `null`，标记「不可判定」，回退保守冲突并保留本地，绝不覆盖数据。
- 性能：只在「两端都改过」的冲突路径执行，最多 256 次内存 SHA-256；正常同步路径零额外开销，不做全表扫描，不需要新增索引或列。

## 3. 位置冲突矩阵（B1–B12，实际采用规则）

| 场景 | 本地 | 远端 | 实际规则 | 结果 |
|---|---|---|---|---|
| B1 | 自动，内容与远端相同 | 同 | 指纹一致 → skipped；manual 保持首次导入值（iOS 新建默认 1） | 幂等 |
| B2 | 手动位置 A | 自动（未改） | 基线==远端指纹 → 冲突保留本地，基线不推进，冲突去重 | 保护手动位置 |
| B3 | 自动（未改） | 手动位置 B | 基线==本地指纹 → 接受覆盖，坐标变化写 `is_position_manual=1` | 接受远端手动 |
| B4 | 手动 A | 手动 A | 指纹一致 → skipped | 幂等 |
| B5 | 手动 A | 手动 B | 三路反演成功但 `position_x/y` 双端冲突 → 整条冲突保留本地，记录 `sync_conflicts` | 确定性本地优先 + 显式冲突 |
| B6 | 手动位置 A | 改 annotation（位置未变） | 三路字段级合并 → 位置 A + 远端 annotation，manual 保持 1；基线记远端指纹并写 `sync_rejected` 防回跳 | 字段级合并 |
| B7 | 改 annotation | 手动位置 B | 三路字段级合并 → 位置 B + 本地 annotation，manual=1 | 字段级合并 |
| B8a | 改 annotation | 改 width | 不同非位置字段分别采纳，manual 保持原值 | 字段级合并 |
| B8b | 改 annotation | 改 annotation（另一值） | 同字段双端冲突 → 整条冲突保留本地，基线不推进 | 显式冲突 |
| B9 | 本地新建节点 | 推其他节点 | 本地行无基线，不进入覆盖分支 | 本地节点保留 |
| B10 | 不存在 | 新建节点 | 插入并写 `is_position_manual=1`（§18 保守默认），基线=远端指纹 | 正确导入 |
| B11 | 已删除 / 已修改 | 另一端改位置 / 删除 | 沿用删除冲突协议：`expectedFingerprint` 不符→删除冲突；行不存在时按幂等重插 | 按既有协议 |
| B12 | 任意 | 重复相同 Snapshot | `skipped`（幂等）或 `sync_rejected skipped`（字段级合并后），不产生位置跳动 | 幂等 |

## 4. 双端手动位置冲突处理

- **变化证据**：由共同祖先向量反演得出每个字段的「本地是否变化 / 远端是否变化」；`is_position_manual=true` 本身**不构成**「谁最后改了位置」的证据。
- **裁决规则**：两端都改了位置且值不同 → 不自动采纳任一端，保留 Desktop 本地行与 `manual=1`，基线不推进，落 `sync_conflicts` 供用户显式裁决「保留电脑版本 / 接受手机版本」。同一远端指纹重复推送由冲突去重保证不膨胀；用户裁决 `remote` 后由 `SyncService.applySingle` 同事务覆盖行、按 §18 位置规则写 manual 并推进基线。
- **额外元数据评估**：不需要新增位置级版本、修改标识或 Migration 28。理由是 8 字段确定性指纹 + 单基线已足以在冲突路径上反演共同祖先；引入新列会扩大协议/兼容面且对旧 iOS 无效。

## 5. 字段级合并原则

`resolveCanvasNodeThreeWay(local, remoteColumns, baselineFp)` 逐字段处理 8 个指纹字段：

1. 仅一端相对基线变化 → 采纳该端；
2. 两端都变且值相同 → 幂等采纳；
3. 两端都变且值不同 → 记录冲突字段，整条返回 `conflict`（不做部分写入）；
4. 基线不可反演 → 返回 `undecidable`，整条保留本地。

合并成功时：`position_x/y` 任一字段相对基线被远端改变 → `is_position_manual=1`；否则保留本地 `is_position_manual`。`created_at/updated_at` 不参与裁决。写入后将基线推进到**远端指纹**（与 iOS 端对齐），并把该指纹记入 `sync_rejected`，因此相同 Snapshot 重放直接 `skipped`，不会把合并结果回跳成远端整条覆盖；远端产生新指纹时以该远端指纹为共同祖先继续合并，仍保留本地手动位置。

`filterKnownColumns(sqlite, table, columns)` 在 `applyUpsert` 与 `SyncService.applySingle` 中过滤掉非目标表列，旧/新客户端多发的未知字段被安全忽略而不影响指纹与落库。

## 6. 客户端兼容矩阵

| 发送端 | 接收端 | 情况 | 预期与实现 |
|---|---|---|---|
| 新 Desktop | 新 Desktop | 无 Canvas 出站同步 | 仅本地写入；不影响对端 |
| 新 Desktop | 旧 iOS | 协议 v2 能力 | 不发送新字段、不升协议，既有 CoffeeLog 拉取等能力不变 |
| 旧 iOS | 新 Desktop | Snapshot 缺 `is_position_manual` | 新建 manual=1；接受覆盖仅坐标变化写 1，非位置变化保留原值 |
| 新 Desktop | 旧 Desktop | 旧版 Schema（≤v26） | 旧二进制无 Guard 的既成限制见 §7；当前新版本不会降级 |
| 旧 Desktop | 新 Desktop | 旧协议上传数据 | 8 字段指纹口径一致；未知字段忽略；受保护位置不被覆盖 |
| Cloud | Desktop | 无业务表 | 不适用，未改动 |

字段区分：字段不存在（旧客户端）按保守规则处理；字段存在 `false` / `true` 不改变 Desktop 本地派生语义（manual 不进指纹、不参与冲突裁决）；客户端不理解该字段仅影响其自身 UI，不导致桌面冲突误判。协议版本保持 **2**，不引入双版本协商。

## 7. 旧 Desktop 数据库降级保护

- 当前版本：`migration-guard.ts` 的 `probeMigrationState()` 在打开可写连接前只读探测，发现 `user_version > maxSupportedVersion` 判 **C4 拒绝**，零 DDL、零写入、不降低 `user_version`、不删除新增列；`MigrationStateError.message` 给出明确中文升级提示：「数据库由较新版本的 BrewPhase 升级，当前版本过旧，不能安全打开该数据目录。请升级 BrewPhase，或使用独立数据库副本进行旧版本兼容性测试」，不提供修改版本号的建议。
- 旧版迁移器（1–26）打开 v27 库：`migrate()` 对所有 `version <= current` 直接跳过，实测不执行任何 DDL、不降低 `user_version`、不删除 `is_position_manual` 列（见测试「旧 Desktop 迁移器打开 v27 库不降级、不删列」）。
- **已知限制（诚实边界）**：已发布且不带 Guard 的旧 Desktop 二进制可能静默打开 v27 库并写入其已知列；这属于旧二进制的运行事实，无法由新版本代码远程阻止，也不通过重写历史发布版本解决。用户应升级到支持 v27 的 Desktop 后再打开同一数据目录。

## 8. 事务与 ACK 语义

- `applyBatch` 整体单事务；逐条失败标 `failed`、该条基线不推进，其余条目照常提交（与协议 §4 一致）。
- 字段级合并与基线推进、拒绝记录写入、`change_log` 位于**同一事务**内；冲突裁决失败不会提前 ACK。
- `SyncService.applySingle` 在单事务内更新行、`is_position_manual` 与基线；`resolveConflict('local')` 写 `sync_rejected` 而不改写基线，语义与既有协议一致。
- 冲突去重保证同一实体 + 相同远端指纹 + 相同操作不随轮询膨胀。

## 9. 测试矩阵

`Desktop/tests/integration/canvas-sync-conflict.test.ts` 23 项（真实临时 SQLite 文件 + 真实 `applyBatch`/`SyncService`/repository，断言最终行数据、坐标、manual、基线、拒绝记录与冲突表）：

- 位置冲突：B1–B5、B12、双端修改时间与 Snapshot 顺序不一致；
- 字段独立合并：B6、B7、B8a、B8b、B9、B10、B11；
- 客户端兼容：旧协议无 manual、显式 manual=false/true、未知字段、指纹与协议版本不变；
- 数据一致性：部分节点失败与重试、跨连接并发重放、基线不可反演保守冲突、`resolveConflict('remote')` 事务、旧 Desktop 降级保护与 C4 零写入拒绝；
- 既有回归：`canvas-sync-isolation.test.ts`（20）、`sync.test.ts`、`sync-special.test.ts`（19，含 HTTP 空 body 400 中断防护）、`migration-guard.test.ts`（45）。

## 10. 已知限制

1. 字段级三路合并仅对 `canvasNode` 生效；其他实体仍按整条记录四态合并，其字段级冲突保留既有行为。
2. 基线指纹不可反演（多候选或无解）时回退保守冲突，不自动合并。
3. 双端手动位置冲突采用本地优先 + 显式冲突队列；没有跨端最后写入时间语义，也不把 `updated_at` 当作位置修改时间。
4. 旧 Desktop 二进制（无 Guard）的静默打开风险见 §7；新版本无法远程修复已发布旧二进制。
5. E2E（真实 Electron 窗口）按用户数据目录隔离要求未运行，记为 NOT RUN；同步协议与持久化语义由真实 SQLite 集成测试验证。
