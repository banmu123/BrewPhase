# 数据模型映射（iOS SwiftData → Desktop SQLite）

桌面端有**自己的** SQLite 库，不直接读写 iOS 的 SwiftData 文件。映射只保证语义一致：
UUID 稳定、字段含义一致、关系与级联一致。物理格式可以不同（时间存 epoch 毫秒、
布尔存 0/1），同步时由适配层转换。

## 1. 字段对照

| iOS | Desktop `beans` | 说明 |
| --- | --- | --- |
| `id: UUID` | `id TEXT PK` | 保持同一个 UUID，跨端可对齐 |
| `name` / `roaster` / `origin` / `process` | 同名列 | 直接映射 |
| `roastLevelRaw` | `roast_level` | 取值 `light/medium/mediumDark/dark/espressoBlend`（**五档，含意式拼配**） |
| `roastDate` / `purchaseDate` / `openDate` | 同名 `*_date INTEGER` | epoch 毫秒，可空 |
| `weightG` / `remainingG` / `price` | `REAL` | 克与金额 |
| `flavorTagsRaw` | `flavor_tags_raw` | **沿用 iOS 的 `\u001F` 分隔**，同步时零转换 |
| `statusRaw` | `status` | `active/finished` |
| `stockCountedAt` | `stock_counted_at` | 人工盘点时刻；决定旧冲煮是否参与自动退粉 |
| `createdAt` / `updatedAt` | `INTEGER` | epoch 毫秒 |

| iOS | Desktop `brews` | 说明 |
| --- | --- | --- |
| `bean`（关系） | `bean_id REFERENCES beans(id) ON DELETE CASCADE` | 删豆子带走它的冲煮（iOS 同一规则） |
| `date` / `method` / `grinder` / `grindSize` / `waterTemp` | 同义列 | |
| `coffeeG` / `waterG` / `timeSeconds` | `REAL/REAL/INTEGER` | 比例是派生的，不存 |
| `score` / 五项感官 | `INTEGER` | |
| `flavorTagsRaw` / `notes` | 同名 | |
| `stockDeductedG` | `stock_deducted_g REAL NULL` | **实际**扣掉的克数；`NULL` = 旧数据，按粉量退 |

| iOS | Desktop `tastings` | 说明 |
| --- | --- | --- |
| `bean` | `bean_id ... ON DELETE CASCADE` | |
| `brewID` | `brew_id TEXT NULL` | 镜像记录指向生成它的冲煮；手动记录为空 |
| `dayAfterRoast` | `day_after_roast` | iOS 存了但界面用 `resolvedDayAfterRoast` 现算；桌面端只在生成镜像时写一次 |
| `sourceRaw` | `source` | `manual/brew` |

| iOS | Desktop `coffee_logs` | 说明 |
| --- | --- | --- |
| `CoffeeLog`（新增） | `coffee_logs` | 独立品饮记录；**没有 bean_id / brew_id 外键** |
| `name` / `drinkTypeRaw` / `placeName` | `name` / `drink_type` / `place_name` | `drink_type` 用稳定英文键（`pourOver/...`），空串 = 未填 |
| `tastedAt` | `tasted_at INTEGER` | epoch 毫秒；列表与指纹都按它 |
| `flavorNotes` / `notes` | `flavor_notes` / `notes` | |
| `imagePath` | `image_path TEXT NULL` | 媒体文件名，与记录共用 media 目录；**Desktop → iOS 拉取时投影为 null**（第一阶段不反向传图） |
| `createdAt` / `updatedAt` | `INTEGER` | epoch 毫秒 |

**CoffeeLog 同步方向（2026-12-01 更新）**：

- iOS → Desktop：原有 `POST /api/sync/apply` 推送，字段与指纹两端镜像。
- Desktop → iOS：`GET /api/sync/changes` 可选拉取（manifest 声明
  `capabilities.coffeeLogPull`）。**仅 coffeeLog**；按本机 `deviceId` 过滤来源，
  只回推桌面本地新建 / 修改 / 删除的记录；imagePath 投影为 null。
- iOS 用专用入站状态 `sync.coffeeLog.inbound.v1`（游标 + 远端指纹 + 来源标记）
  管理，与出站基线 `sync.baseline.v1` 分离；桌面来源记录不回推，避免回环。
- iOS 咖啡页只读展示「最近品饮 / 全部品饮记录 / 详情」，不提供编辑入口。
- Canvas 与其他桌面本地数据**永远不**经此接口回推 iPhone。

详见 [SYNC_PROTOCOL.md 附录 A](SYNC_PROTOCOL.md)。

| iOS | Desktop | 说明 |
| --- | --- | --- |
| `PhaseRule` | `phase_rules` | 五档各一行；默认值逐个对过 `DefaultPhaseRules` |
| `PhaseReminder` | `phase_reminders` | **只存意图**（豆子、时机、时间、enabled）。iOS 的 `identifier` 是设备本地的通知 id，不同步、不复制 |
| `EmbeddingRecord`（RAG） | 不建表 | 派生索引，不是用户数据；桌面端需要时重建 |

| iOS | Desktop `records` / `record_tags` / `record_tag_links` | 说明 |
| --- | --- | --- |
| `Record` | `records` | 四种载体：`link/image/video/text`；`media_path`/`preview_path` 存**文件名** |
| 标签数组 | `record_tags` + `record_tag_links` | 多对多关系表；同名标签唯一 |
| `RecordTag.records` | 关系表的反向查询 | 不存数组 |

| iOS | Desktop `canvases` / `canvas_nodes` / `canvas_strokes` | 说明 |
| --- | --- | --- |
| `Canvas` | `canvases` | |
| `CanvasNode` | `canvas_nodes` | 字段一一对应：`canvas_id`、`record_id`、世界坐标、尺寸、`z_index`、`annotation`；**唯一索引 (canvas_id, record_id)** 防重复 |
| —（新增） | `canvas_strokes` | 笔迹：`tool_type`、`points`（世界坐标 JSON 数组）、`color`、`width`、`opacity`、`z_index` |

> **CanvasStroke 的现状**：iOS 端没有对应的模型与渲染。桌面端这一版只建表与结构，
> 不宣称两端都能看到笔迹——真正的两端支持要等 iOS 加上模型与画布渲染。

## 2. 关系与级联

```
Bean 1─n Brew      (cascade)
Bean 1─n Tasting   (cascade)
Bean 1─n PhaseReminder (cascade)
CoffeeLog 独立（无关系；删 Bean / Brew / Tasting 不级联）
Record n─n RecordTag (record_tag_links, 两边 cascade)
Canvas 1─n CanvasNode (cascade)
Record 1─n CanvasNode (cascade)   ← iOS 由应用层 CanvasNodeStore 清理，桌面端用外键
Canvas 1─n CanvasStroke (cascade)
```

桌面端把「删记录要清节点」交给数据库外键（`PRAGMA foreign_keys = ON`），iOS 交给
`CanvasNodeStore`。**语义相同**：删节点永远不删记录；删记录一定清掉引用它的节点。

## 3. 库存语义（与 `BrewRecorder` 逐条对齐）

| 场景 | 规则 | 桌面实现 |
| --- | --- | --- |
| 新建冲煮 | 扣 `min(remaining, coffeeG)`，记实扣量 | `deductStock` |
| 编辑冲煮 | 按「新粉量 − 原实扣量」调整；实扣量按实际变动修正 | `adjustForEdit` |
| 删除冲煮 | 退**实扣量**（不是粉量），并删掉镜像品鉴 | `refundStock` + `appliedDeduction` |
| 人工盘点后 | 盘点前创建的冲煮不再参与退粉 | `isSettledForStock` |
| 删除失败 | 回滚库存与状态 | `db.transaction` |

单测逐条覆盖这些边界（`tests/unit/inventory.test.ts`）。

## 3.5 元数据所有权（Phase 3.1）

Record 的元数据字段有**两个家**，不能混：

| 位置 | 内容 | 进同步指纹 |
| --- | --- | --- |
| `records.*` | iOS 同步来的抓取结果 + 桌面用户手写的标题/备注/URL | ✅ |
| `record_metadata.*` | Desktop 自己抓的标题/摘要/封面/作者/仓库统计/抓取状态 | ❌ |

- 同一个字段名（如 title/summary/thumbnail）两边都有，**展示时记录字段优先**，
  本地派生只补空；写入时永不交叉。
- 用户手写的标题 → `records.title`；自动抓到的标题 → `record_metadata.title`，
  在 Inspector 里只作 placeholder，用户不输入就不会被保存成用户数据。
- URL 变化 → `record_metadata` 整行作废并按新 URL 重建；记录不再需要该行时
  随外键级联删除。
- 详细规则与回归场景：[SYNC_METADATA_CONSISTENCY.md](SYNC_METADATA_CONSISTENCY.md)。

## 4. 同步元数据（预留）

`sync_meta` 与 `change_log` 不改变业务表，只记录「谁在什么时候改了哪条、改到第几版」。
每次写操作与业务写入**同一个事务**，避免出现「数据改了、日志没记」的洞。

---

## Phase 2 附录：同步对齐后的修订（2026-11-07）

迁移 002（`sync-align-ios`）后，本表的「Desktop 缺失」列已全部补齐：

- `beans.is_sample` / `canvases.is_sample`：示例数据标记随数据同步。
- `records.content_kind / link_page / repository_issues / repository_license`：
  iOS LinkProvider 体系的完整元数据。
- `devices.last_sync_at`：每设备独立 Token（服务端只存哈希），可撤销。
- 新表 `sync_baseline`（内容指纹基线）/ `sync_conflicts`（两端同改的裁决队列）。
- `phase_reminders`：v1 建表，本版纳入同步实体（只同步意图，不同步系统通知
  identifier——每端自行重建通知）。

逐字段核对记录见 `FEATURE_PARITY_AUDIT.md`。
