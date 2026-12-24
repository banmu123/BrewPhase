# BrewPhase 同步协议 v2（iOS → Desktop，局域网 TLS，已实现）

> 协议版本号（`protocolVersion=2`，wire 与 QR 一致）。**v1 → v2 的唯一变更**
> 是传输层：明文 HTTP → TLS + 证书 pinning（2026-11-27 正式发版前安全审计）。
> 数据语义（§4 合并）与鉴权语义（§2）不变；v1 客户端无法与 v2 桌面端配对
> （`/api/status` 的 protocolVersion 不匹配，探测直接失败——这是有意的
> 安全门，不存在明文回退）。安全模型在 BrewPing 基础上加了证书身份
> （见下）；数据语义见 `FEATURE_PARITY_AUDIT.md`。

## 0. 总则

- 方向：**iOS → Desktop** 单向；协议字段为未来双向预留
  （`originDeviceId` / `revision` / tombstone）。
- 传输：局域网 **HTTPS**（端口首选 **47821**，被占自动回落并把实际端口写进
  二维码）。桌面端生成 **ECDSA P-256 自签证书**（私钥只存桌面 userData，
  0600），**只监听 TLS**——不存在明文回退。
- **证书身份与 pinning**：证书的 SHA-256（hex，对整份证书 DER）经配对二维码
  交付给 iOS（`certFingerprint` 字段）；iOS 存 Keychain（`desktop.certFingerprint`），
  对**每一次连接**做证书 pinning：leaf 证书 DER 的哈希必须等于 Keychain 里的
  指纹——不匹配、或未配置指纹时**取消连接**。iOS 侧实现是 URLSessionDelegate
  的 serverTrust 处理（自签证书不依赖系统信任链）。
- 证书轮换：桌面端重新生成证书后指纹变化，旧配对设备会被 pinning 拒绝——
  重新扫码配对即恢复（配对把新指纹重新交付）。轮换不撤销设备授权。
- 应用层防护**保留**（纵深防御）：一次性高熵配对码 + 每设备独立 Token
  （服务端只存 SHA-256）+ 时间戳/nonce/HMAC 防重放。
- 发现：二维码直连（`host`/`hosts` 候选）。Bonjour（`_brewphase._tcp`）作为
  增强项后置，TXT 约定：`deviceId/deviceName/protocolVersion/port`。

## 1. 配对

1. 桌面端「连接新手机」→ 生成 **128-bit 高熵码**（`randomBytes(16)`，base64url
   22 字符；仅存 SHA-256，服务端不留明文），**2 分钟有效、一次性**；
   二维码 = `brewphase://pair?host=&hosts=&port=&deviceId=&deviceName=&pairingCode=&certFingerprint=&protocolVersion=2&expiresAt=`。
   `hosts` 携带全部实际可达的局域网地址（多网卡；物理网卡 en* 优先，
   VPN/容器虚拟网卡降权）。`certFingerprint` 是桌面同步证书的 SHA-256
   （hex，小写，64 字符）——**协议 v2 必填**，iOS 据此对配对与后续全部连接
   做 pinning。明文只在生成时返回一次、由设置页界面状态持有；
   重新生成 = 旧码立即作废，`PairingService` 不为「返回同一个码」缓存明文。
2. iOS 扫码（AVFoundation；解析只有 `SyncPairingLink.parse` 一处）→
   **先逐一探测候选地址的 `GET /api/status`**（HTTPS + 指纹 pinning，验证
   service + protocolVersion，每候选 2s 超时），对**验证可达的第一个地址**发
   一次 `POST /api/pair {pairingCode, deviceName}`——配对码一次性，绝不向多
   地址并发兑换；响应丢失时由用户重新生成二维码。
3. 校验（恒定时间比较 + 双维限速：单源 5 次/5 分钟、全局 30 次/5 分钟、冷却 60s、
   「无码可兑不计数」）→ 签发 32 字节 Token：桌面端存哈希进 `devices` 表，
   iOS 存 Keychain；**码立即作废**。
4. 响应：`{token, deviceId, desktopDeviceId, desktopDeviceName, protocolVersion}`。
   配对完成后 iOS 把 `certFingerprint` 连同凭据一起存 Keychain。
5. 端口策略：所有发布地址共用**同一个端口**（首选 47821，被占则统一探测一个
   空闲端口再绑全部地址；任一地址失败整体回滚重试）。没有可用局域网 IPv4
   时**不出二维码**，设置页提示检查网络——绝不给手机展示连不上的
   `127.0.0.1`。

## 2. 请求鉴权

| 项 | 规则 |
|---|---|
| 传输 | **TLS**（自签证书 + iOS 侧证书 pinning；v2 起所有请求） |
| 身份 | `Authorization: Bearer <token>`（服务端 `sha256(token)` 查 `devices`，`revoked_at` 非空拒绝） |
| 读（GET） | 仅 Bearer（TLS 内传输；重放无害，同 BrewPing） |
| 写（POST） | 额外 `x-bp-timestamp`（ms，窗口 ±120s）+ `x-bp-nonce`（有界去重 2048）+ `x-bp-signature = HMAC-SHA256(token, timestamp \n nonce \n sha256(body))`——TLS 之上的纵深防御，应用层重放防护不依赖 TLS 信任 |

## 3. 接口

| 路由 | 说明 |
|---|---|
| `GET /api/status` | 无鉴权健康检查 `{service, protocolVersion, tls}`（v2 起 `tls=true`；客户端同时做证书 pinning） |
| `GET /api/sync/manifest` | 连通性/版本探针 `{protocolVersion, desktopDeviceId}`；iOS 只检查请求成功，不消费响应体 |
| `POST /api/sync/apply` | 批量合并（见 §4），返回 `{appliedCount, skippedCount, conflictCount, failedItems[], results[]}`（逐条 `{entityType,id,status,reason?}`） |
| `POST /api/sync/media/manifest` | 清单比对 → `{missing[], have[], rejected[]}` |
| `POST /api/sync/media/chunk?name=&offset=` | 256KB 分块追加；offset 必须等于已收字节数（断点续传查询 `GET /api/sync/media/offset`）；同名分块互斥 |
| `POST /api/sync/media/finalize` | 整文件大小 + SHA-256（流式）校验 → 原子落位；失败清理临时文件 |
| `POST /api/sync/wipe` | **清空同步实体**（撤销配对时用）。body 必须带 `{"confirm":"DELETE_SYNCED_CONTENT"}`，否则 400；返回 `{records,tags,canvases,mediaFiles}` |
| `POST /api/unpair` | **撤销这台设备的授权**（解除配对时用）。Bearer + HMAC；成功返回 `{revoked:true}`，重复调用返回 `{revoked:true,already:true}`（幂等，响应丢失后重试不报错）；撤销后该 token 立即失效 |

## 4. 合并语义（非破坏性）

对每条 upsert（id + fingerprint + payload）：

| 桌面端状态 | 动作 |
|---|---|
| 行不存在 | 插入（`created_at/updated_at` 缺省补 now；iOS payload 带了原始 `createdAt` 则保留），记基线指纹 |
| 本地指纹 == 来端指纹 | 跳过（幂等：重复同步不重复插入、不重复扣库存） |
| 基线存在且基线 == 本地指纹 | 桌面端没改过 → 接受 iOS 覆盖 |
| 基线存在且基线 == 来端指纹 | iOS 没改、桌面端改了 → **冲突**，保留本地 |
| 其余（两端都改 / 无基线） | **冲突**，保留本地 |

- 冲突落 `sync_conflicts`（双方指纹 + 远端 payload + `remote_operation`），
  设置页可裁决「保留电脑版本 / 接受手机版本」；未裁决不影响其他数据。
  **去重**：同一实体 + 相同远端指纹 + 相同操作的未裁决冲突只保留一条，
  反复同步不膨胀；远端内容再变（指纹不同）才新增。
- **「保留电脑版本」裁决持久化**（`sync_rejected` 表，2026-11-07）：裁决时
  记录被拒的远端指纹、**不改写基线**——相同远端内容再推直接 skipped
  （iOS 端基线随之收敛，不重复冲突）；远端真实变化（新指纹）重新进入合并
  （可能产生新冲突），绝不静默覆盖。裁决「接受手机版本」会清除该实体的
  拒绝记录。
- **删除必须带 `expectedFingerprint`**（iOS 上次成功同步的基线指纹）：

  | 桌面端状态 | 动作 |
  |---|---|
  | 行不存在 | 幂等跳过（同时清基线） |
  | 本地指纹 == expectedFingerprint | 桌面端没改过 → 允许删除 + 清基线 |
  | 指纹不一致 / 未提供基线 | **删除冲突**（`remote_operation='delete'`），桌面数据原样保留；裁决「接受删除」才真正删除并清基线 |

- 引用缺失（如 brew 指向不存在的 bean）→ `failedItems` 带原因，**不静默丢弃**，
  也不让单条失败拖垮整批。
- **PhaseRule 特例**：`roastLevel` 是自然标识（两端默认规则 UUID 各自生成），
  同一烘焙度只保留一份有效规则。命中既有规则后**仍走同一套四态检测**：
  字段一致 → skipped；桌面端无基线 → 冲突（不覆盖桌面数据）；基线 == 本地
  → 原位更新。基线记在**桌面行 id** 上，不悬空。
- **recordTagLink 关系实体**：Record ↔ Tag 多对多，确定性 id = `recordId:tagId`
  （复合主键表，专用读写删路径）；依赖 record 与 tag 已存在，缺失进
  `failedItems` 等下轮重试；删除关系按解析出的复合键删。
- **逐条结果**：`apply` 返回 `results[]`
  （`{entityType, id, status: applied|skipped|conflict|failed, reason?}`），
  iOS 按条提交基线——applied/skipped 推进，conflict/failed 保留原基线，
  绝不「整批 200 就全部提交」。
- 整批一个事务；事务失败整批回滚并报告。

### Canvas 数据所有权（iOS → Desktop 单向，2026-11-11 明确）

**iOS → Desktop 是允许的；Desktop → iOS 永远不允许。** 桌面端 Canvas 是独立的
本地创作空间，用户在 Desktop 的创作、编辑与整理都不会反向修改 iPhone 数据。

| 类别 | 范围 | 行为 |
| --- | --- | --- |
| `ios_source` | iOS 已有的 `canvas` / `canvasNode`（含位置、尺寸、层级、annotation） | `SyncSnapshotBuilder.canvasBatches()` / `nodeBatches()` 推送到 Desktop；本地未改动时 iOS 是唯一事实来源 |
| `desktop_local` | 新建/改名/删除桌面画布、添加节点、拖动、缩放、zIndex、annotation、便签、笔迹、MCP 写入 | **只改 Desktop 本地 SQLite**；不写 `sync_baseline`、不发起任何向 iPhone 的同步请求 |

- **不需要来源标记列**：`sync_baseline` + 指纹 + `sync_conflicts` + `sync_rejected`
  已能区分「iOS 来源且未改」「桌面改过」「桌面独有（无基线）」三种状态。不动
  schema、不加 migration、不影响历史数据，对旧版 iOS 完全兼容。
- 桌面端改过之后，基线仍是 iOS 上次同步的指纹：iPhone 再推旧内容会命中
  §4「基线 == 来端指纹 → 冲突，保留本地」；桌面独有实体没有基线，同样落冲突
  分支，**不会被下一次同步抹掉**。删除请求也不能绕过检查（`expectedFingerprint`
  对不上 → 删除冲突）。只有用户在设置页显式裁决「接受手机版本」才允许覆盖或
  删除桌面内容。
- `canvasNote` / `canvasStroke` 是 **Desktop 本地能力**（iOS 无对应同步模型）：
  入站批次在 `snapshot-importer.applyBatch` 一律拒绝（`failed`，不写本地表）。
  `POST /api/sync/apply` 不校验 `entityType` 白名单，所以这条边界在导入器收口。
- MCP 的 `create_canvas` / `add_record_to_canvas` / `create_canvas_note` /
  `update_canvas_note` / `annotate_canvas_node` 全部是本地写入，响应带
  `sync_status: desktop_local_only`；授权、scope、幂等键、`expected_updated_at`
  与写入审计不受影响，见 `docs/MCP_TOOLS.md`。
- 回归覆盖：`Desktop/tests/integration/canvas-sync-isolation.test.ts`
  （首次导入 / 本地修改 / 旧数据 / 双方修改 / 删除保护 / 桌面独有画布 / 清空边界）。
- **C3 手动位置字段级冲突裁决（Phase 3 Batch 2）**：协议主版本仍为 **2**、`is_position_manual`
  不进 8 字段指纹、iOS 线格式不变。当 `canvasNode` 两端都相对基线变化时，由基线指纹确定性
  反演共同祖先（≤256 次 SHA-256），仅对无歧义字段做三路合并；位置仅远端变化写 `manual=1`，
  双端位置或同一字段冲突则保留本地并落 `sync_conflicts`。详见
  `docs/architecture/PHASE_3_BATCH_2_SYNC_CONFLICT_SEMANTICS.md` 与
  `Desktop/tests/integration/canvas-sync-conflict.test.ts`。

## 5. 指纹（两端同规则）

`SHA-256(规范串)`；规范串 = 固定字段序 + `\u{1F}` 分隔；字符串原样、`nil` → `~`、
布尔 → `true/false`、数字 → 最多 6 位小数去尾零（跨语言 `1` ≡ `1.0`）。
**不含时间戳**（防 iOS 触碰 updatedAt 造成假变更）；Record 的
`mediaPath/previewPath`（稳定文件名，两端同名）**参与指纹**。字段序见
`snapshot-importer.ts localFingerprint` 与 `SyncSnapshotBuilder.swift`，两处互为镜像，
改一处必须改另一处并同步测试。

> **Record 指纹覆盖的都是「iOS 同步数据 + 桌面用户编辑」**：`carrier/title/note/
> url_string/canonical_url/provider/content_kind/platform_content_id/link_page/
> source_name/author_name/summary/thumbnail_url_string/metadata_status/
> repository_*/media_path/preview_path/is_sample`。
> Desktop 的 Link Resolver **不写这些列**——它抓到的标题/摘要/封面/统计/状态
> 全部落在 `record_metadata`（Desktop 单方派生数据，**不进指纹**），展示时按
> 「记录优先、本地派生补空」组装。否则自动补全会让本地指纹偏离 iOS 指纹，
> 下次同步变成假冲突。所有权与回归场景见
> [SYNC_METADATA_CONSISTENCY.md](SYNC_METADATA_CONSISTENCY.md)。

### CoffeeLog（品饮记录，2026-11-30）

- `entityType = "coffeeLog"`，表 `coffee_logs`；**不依赖** bean / brew / tasting，
  没有外键。字段：`name / drinkType / placeName / tastedAt / flavorNotes /
  notes / imagePath`。
- 指纹字段序：`name, drink_type, place_name, tasted_at, flavor_notes, notes,
  image_path`；`createdAt/updatedAt` 不进指纹。iOS 镜像见
  `SyncSnapshotBuilder.coffeeLogBatches`。
- `imagePath` 与记录媒体同为稳定文件名；iOS `mediaManifest()` 会带上它，
  Desktop 收到后落同一 media 目录。
- **方向（2026-12-01 起）**：iOS → Desktop 的原有推送保持不变；**新增
  Desktop → iOS 的 CoffeeLog 可选拉取**（协议主版本仍为 1，见 §3 / 附录 A）。
  iOS 侧新增的 CoffeeLog 可同步到 Desktop；Desktop 本地新建 / 修改 / 删除的
  CoffeeLog 由 iOS 主动拉取后在 SwiftData 落库，并在咖啡页「最近品饮」与
  「品饮记录」列表中只读展示。
- Canvas 与其他桌面本地数据**永远不通过本接口回推**（见 §Canvas 数据所有权
  与附录 A 的白名单）。

## 6. 媒体

- 清单项：`{name, sha256, byteSize, mediaType, mimeType}`；mimeType 按扩展名 +
  iOS 侧真实字节判定；视频（mov/mp4/m4v）由 **MediaStore 单独枚举**，
  不依赖 iOS 备份的 JPG 附件清单。
- **本地引用读取失败显式报告**（进同步结果的 failed 计数），不静默跳过。
- 名字沿用 iOS 存储名，桌面端 `isSafeMediaName` + 扩展名白名单双重校验；
  `offset` 查询同样过白名单（防路径穿越）。
- **流式传输**（两端）：iOS `FileHandle` 分块读 + 增量 SHA-256（断点续传时
  前缀只喂哈希不上传，整文件哈希仍完整）；桌面端 `createReadStream` 流式
  校验，全程内存占用 ≤ 一块。分块 256KB；块级追加校验偏移；同名分块写入
  进程内互斥。临时区 `.incoming` → 校验通过原子 rename 进媒体目录；失败清
  临时文件。**独立 chunk 哈希未实现**——请求体完整性由 HMAC（覆盖 body）
  保证，与「每块单独哈希」是两回事。
- 桌面端第一版**完整保存视频文件**（不丢弃），界面先展示封面与信息。

## 7. 游标语义（区分）

- `change_log.seq`：桌面端全局变更流水（未来双向拉取的游标）。
- `sync_baseline`（entity_type, entity_id → fingerprint）：**本方向**的去重基线。
- 两者不可混用；本版 iOS 端基线存 UserDefaults（非敏感），桌面端基线入库。

## 8. 时间

全部 **epoch 毫秒**。iOS `Date` 转换带防御：秒值（< 1e11）自动 ×1000。
业务 UUID 原样保留，禁止重新生成。

## 9. 桌面端事件（UI 自动刷新）

同步写库之后，桌面端需要主动告诉界面「数据变了」，否则用户得切页才看得到。
通道沿用已有的 `sync:changed`：

```
SyncServer.onChanged → SyncService.onEvent({type:'state-changed'})
  → 主进程遍历窗口 webContents.send('sync:changed')
  → preload api.sync.onChanged(listener)
```

**广播点（服务端锁死，不要在渲染层猜）**：

| 时间点 | 位置 | 广播 |
| --- | --- | --- |
| `applyBatch()` 事务提交后（含全部 skipped） | `server.ts` `POST /api/sync/apply` | 是 |
| 单个媒体块写入 | `POST /api/sync/media/chunk` | **否**（一张图几十块，每块刷新会把页面刷成幻灯片） |
| finalize 校验通过、文件原子落位 | `POST /api/sync/media/finalize` | 是 |
| finalize 校验失败 | 同上 | 否（残缺文件不该让页面以为能显示） |
| 鉴权失败 / 参数非法 | 各路由入口 | 否 |
| 配对成功、服务启停、冲突裁决 | `server.ts` / `sync-service.ts` | 是（状态变化） |

**渲染层怎么消费**：

- `RecordsPage` 用 150ms 窗口合并（`src/shared/coalesce.ts`）：一次同步可能来
  apply + 多个 finalize，只查一轮库；组件卸载时 `cancel()` + 解绑。
- **媒体版本**：记录比文件先到，图片此时是破图。若 `bpmedia://` URL 不变，
  浏览器会沿用上次失败的结果，finalize 后仍然不显示。所以每次同步事件把
  版本号 +1，URL 带上 `?v=`，强制重新请求。
- 元数据补全是**另一条通道** `records:metadata-updated`（`ResolveQueue.onSettled`），
  与同步事件各订阅各的，不要合并成一个：两者的触发时机与失败语义都不同。

## 10. 清空与撤销授权（解除配对）

`POST /api/sync/wipe` 清空**同步内容 + 全部咖啡数据**（2026-11-09 起咖啡并入）：

| 清掉 | 保留 |
| --- | --- |
| records / record_tags / record_tag_links / record_metadata | **phase_rules**（全局配置，删了会被默认值填回来） |
| canvases / canvas_nodes / canvas_notes / canvas_strokes | devices / local_state |
| **beans / brews / tastings / phase_reminders** | |
| 记录与豆子引用的媒体文件（连同 `_thumb` 变体） | |
| sync_baseline / sync_conflicts / sync_rejected / change_log（上述全部实体） | |

历史说明：2026-11-09 之前豆子、冲煮、品鉴是保留的，理由是「它们只属于这台 Mac」；
但咖啡本来就会从 iPhone 同步过来，清空后留着它们只会让用户以为清空失败了。
现在全部并入清空，**两端确认文案都必须写明「包括 Mac 上自己录入的」**——
这是不可恢复的批量删除，文案与行为必须一致。

**桌面本地 Canvas 创作同样在清空范围内**（这是既有边界，未改变）：Mac 上自己
新建的画布、便签、笔迹，以及调整过的节点位置都会随画布一起删除，确认文案
必须点名，不能只用「画布」概括。`canvas_notes` 是显式删除，不依赖外键级联。
**「只撤销授权」与「关闭同步服务」都不调用 wipe**，本地 Canvas 保持原样。

两端都能触发：iPhone「解除配对」选「解除并清空」，或 Mac 设置页「撤销授权」选
「撤销并清空内容」。iOS 侧顺序固定为**清空（可选）→ 撤销授权 → 清本地 Keychain**：
撤销授权必须排在清空之后（token 一撤销，wipe 就发不出去）；本地凭据最后一定会清，
用户要断开就必须能断开。任何一步失败都如实告诉用户——断开成功 ≠ 清空成功 ≠
授权已撤销，三件事不能合并成一句话。

**撤销授权是独立的一步**（`POST /api/unpair`），不包含在 wipe 里：wipe 只删同步
内容，授权记录（`devices` 行）保留。以前只有「清空」没有「撤销」，手机端解除配对
后 Mac 上那条授权仍然有效，下次配对又会新增一条，同一个名字在设置页里越积越多。
现在 iPhone 解除配对时会把当前设备的 token 置为已撤销，Mac 的设备列表随
`sync:changed` 立即刷新。

## 11. 自动推送（任何数据变更后）

iOS 在 `SyncAutoPush.install`（App 拿到容器时注册）监听 Core Data 的
`NSManagedObjectContextDidSave`：**咖啡、记录、画布、标签的任何落库**都会
触发 `SyncManager.scheduleAutoSync`——2 秒窗口合并，未配对直接返回，
`isRunning` 保证与手动「立即同步」互斥（第二轮直接放弃，因为快照是当前状态，
排队跑过期快照没有意义），失败只更新 `phase`，不弹窗。

这条链路依赖「SwiftData 的 save 会发 Core Data didSave 通知」，由
`SyncAutoPushTests` 守护：通知断了，测试先红，而不是自动同步悄悄失效。

媒体清单的 SHA-256 按 `(路径, 大小, mtime)` 缓存（`SyncSnapshotBuilder.fileSHA256`）：
否则每编辑一条记录都要把所有视频从头读一遍，自动推送会变成卡顿源。

---

## 附录 A：Desktop → iOS 的 CoffeeLog 拉取（可选能力，2026-12-01）

### A.1 协议与兼容

- **协议主版本不变**（`protocolVersion` 仍取 `SYNC_PROTOCOL_VERSION`）。本能力是
  `GET /api/sync/manifest` 里的可选字段 `capabilities.coffeeLogPull: true`。
- 旧版 iOS 解码时忽略未知字段 → 不拉、继续原有出站；新版 iOS 面对没有声明该
  能力的桌面端 → 跳过 pull、继续原有出站。**不存在因为本能力导致的配对失败**。
- 传输沿用现有 HTTPS + 证书 pinning + Bearer 鉴权。GET 读路径不需要写签名
  （§2：读仅 Bearer）。

### A.2 接口与响应

```
GET /api/sync/changes?since=<seq>&limit=<limit>
```

- `since` 缺省 0，必须为非负整数；`limit` 缺省 50、上限 200；非法参数 400。
- 游标是 `change_log.seq`（全局、自增），与本方向的专用基线配套。
- 响应：

```json
{
  "changes": [
    { "seq": 123, "entityType": "coffeeLog", "entityId": "uuid",
      "operation": "upsert", "revision": 2, "fingerprint": "sha256",
      "payload": { "id": "uuid", "name": "...", "drinkType": "pourOver",
                   "placeName": "...", "tastedAt": 1796000000000,
                   "flavorNotes": "...", "notes": "...",
                   "imagePath": null, "createdAt": 1796000000000 } }
  ],
  "nextSeq": 123,
  "hasMore": false
}
```

- delete 是墓碑：`operation: "delete"`、`payload: null`、`fingerprint: null`。
- 同页同一 entityId 的连续变更合并为最后一条；`nextSeq` 取本页原始变更的最后
  seq，重复拉取幂等。当前游标之后没有 coffeeLog 变更时，`nextSeq` 推进到全局
  最大 seq，避免其他实体流水被反复扫描。

### A.3 来源与白名单（安全边界）

- **只返回 coffeeLog**：SQL 层按 `entity_type='coffeeLog'` 过滤，Canvas / Record /
  Bean / Brew / Tasting 一律不进入本接口。
- **只返回桌面本地产生的变更**：按 `change_log.device_id = local_state.deviceId`
  过滤。`local_state.deviceId` 是 `openDatabase()` 生成的 UUID；iOS → Desktop 的
  `apply` 用 `logChange(..., sourceDeviceId)` 写流水，那台设备的 id 不同，天然
  被排除。**不要**用 `sync.desktopDeviceId`（`bp_desk_*`）当本机来源 id。
- upsert 按 `entity_id` 回查 `coffee_logs` **当前行**构造 payload（`change_log`
  的 payload 对 CoffeeLog 恒为 null）；删除事件按操作类型识别墓碑。
- **不传图片**：payload 的 `imagePath` 恒为 null，指纹按相同投影计算；iOS 不保存
  任何 Desktop 本地文件路径，媒体清单也不会因缺失文件报错。图片反向下载是
  独立第二阶段，不在本能力内。

### A.4 iOS 入站状态与顺序

- 专用 UserDefaults 键 `sync.coffeeLog.inbound.v1`，与出站 `sync.baseline.v1`
  **完全分离**。保存 `desktopDeviceId / cursor / remoteFingerprints /
  desktopOwnedIDs / pendingConflictIDs`。
- `desktopDeviceId` 变化（换了台 Mac）→ 入站状态重建；解除配对 → 清理。
- 逐页处理顺序：**应用变更 → `context.save()` 成功 → 再提交 cursor 与指纹**。
  保存失败回滚且不推进游标，下次重试靠同指纹跳过保证幂等。
- 四态：本地不存在→插入（Desktop 独有记录不判冲突）；指纹一致→跳过；Desktop
  来源且 iOS 未改→应用更新；iOS 本地创建或改过→保留本地并记入 `pendingConflictIDs`。
  删除只有「上次成功拉取的指纹 == 本地指纹」才允许，否则保留本地记冲突。
- 回环防护：入站记录的 ID 进 `desktopOwnedIDs`，`SyncSnapshotBuilder` 把它们从
  出站 upserts 排除、但保留在 `currentIDs`（防止被误判为「本地已删除」回推墓碑），
  媒体清单也跳过它们。iOS 本地创建的 CoffeeLog 出站能力不受影响。

### A.5 触发时机

- 手动「立即同步」与本地编辑触发的自动推送照旧；同步顺序为
  manifest → **pull** → 原有一切出站 → 媒体上传。
- App 冷启动与前台恢复各触发一次受控同步，复用同一个 `SyncManager.syncNow`；
  无本地编辑的前台拉取有节流，不建第二套实例、不引入定时器轮询或后台常驻服务。

### A.6 验证

- Desktop 集成测试：`tests/integration/coffee-log-pull.test.ts`（真实 HTTPS +
  真实 SQLite + 真实配对）：401、能力声明、来源过滤、实体白名单、回查当前行、
  墓碑、分页、幂等、参数校验。
- iOS 单测：`BrewPhaseTests/CoffeeLogInboundTests.swift`（内存容器）：首次插入、
  幂等、更新、本地改动保护、删除保护、无基线删除、状态重置 / 清理、回环排除。
