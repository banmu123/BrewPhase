import { sql } from 'drizzle-orm'
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn
} from 'drizzle-orm/sqlite-core'

/**
 * 本地 SQLite 的 Drizzle 定义。**只镜像 iOS 的语义，不复制它的物理格式**：
 * 桌面端有自己的库，UUID 用 TEXT、时间用 epoch 毫秒、标签用 iOS 同款
 * `\u001F` 分隔串（这样同步时一个字段就能原样对上，不必做语义转换）。
 *
 * `sync_meta` / `change_log` 是为增量同步预留的写入日志：每次写操作都必须
 * 落一条 change log，否则「两端各自改过什么」永远查不出来。
 */

export const beans = sqliteTable(
  'beans',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    roaster: text('roaster').notNull().default(''),
    origin: text('origin').notNull().default(''),
    process: text('process').notNull().default(''),
    roastLevel: text('roast_level').notNull().default('medium'),
    roastDate: integer('roast_date'),
    purchaseDate: integer('purchase_date'),
    openDate: integer('open_date'),
    weightG: real('weight_g').notNull().default(0),
    remainingG: real('remaining_g').notNull().default(0),
    price: real('price').notNull().default(0),
    channel: text('channel').notNull().default(''),
    imagePath: text('image_path'),
    /** iOS `flavorTagsRaw`：以 `\u001F` 分隔。 */
    flavorTagsRaw: text('flavor_tags_raw').notNull().default(''),
    notes: text('notes').notNull().default(''),
    status: text('status').notNull().default('active'),
    isSample: integer('is_sample', { mode: 'boolean' }).notNull().default(false),
    stockCountedAt: integer('stock_counted_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [index('beans_updated_at_idx').on(table.updatedAt)]
)

export const brews = sqliteTable(
  'brews',
  {
    id: text('id').primaryKey(),
    beanId: text('bean_id')
      .notNull()
      .references(() => beans.id, { onDelete: 'cascade' }),
    date: integer('date').notNull(),
    method: text('method').notNull().default(''),
    grinder: text('grinder').notNull().default(''),
    grindSize: text('grind_size').notNull().default(''),
    waterTemp: real('water_temp').notNull().default(0),
    coffeeG: real('coffee_g').notNull().default(0),
    waterG: real('water_g').notNull().default(0),
    timeSeconds: integer('time_seconds').notNull().default(0),
    score: integer('score').notNull().default(0),
    acidity: integer('acidity').notNull().default(0),
    sweetness: integer('sweetness').notNull().default(0),
    bitterness: integer('bitterness').notNull().default(0),
    body: integer('body').notNull().default(0),
    aftertaste: integer('aftertaste').notNull().default(0),
    flavorTagsRaw: text('flavor_tags_raw').notNull().default(''),
    notes: text('notes').notNull().default(''),
    /** 实际扣掉的克数；null = 旧数据，删除时按 coffeeG 退。 */
    stockDeductedG: real('stock_deducted_g'),
    createdAt: integer('created_at').notNull()
  },
  (table) => [index('brews_bean_idx').on(table.beanId, table.date)]
)

export const tastings = sqliteTable(
  'tastings',
  {
    id: text('id').primaryKey(),
    beanId: text('bean_id')
      .notNull()
      .references(() => beans.id, { onDelete: 'cascade' }),
    /** 由哪次冲煮生成（镜像记录）；手动记录为 null。 */
    brewId: text('brew_id'),
    date: integer('date').notNull(),
    dayAfterRoast: integer('day_after_roast').notNull().default(0),
    flavorTagsRaw: text('flavor_tags_raw').notNull().default(''),
    score: integer('score').notNull().default(0),
    notes: text('notes').notNull().default(''),
    source: text('source').notNull().default('manual'),
    createdAt: integer('created_at').notNull()
  },
  (table) => [index('tastings_bean_idx').on(table.beanId, table.date)]
)

/**
 * 品饮记录：独立于 Bean / Brew / Tasting。
 *
 * 没有外键——删豆子或冲煮绝不能连带删掉「某天在某家店喝到的一杯」；
 * `image_path` 与记录媒体一样只存主进程校验过的文件名。
 */
export const coffeeLogs = sqliteTable(
  'coffee_logs',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    /** 稳定英文键（pourOver/americano/...），空串 = 未填。 */
    drinkType: text('drink_type').notNull().default(''),
    placeName: text('place_name').notNull().default(''),
    tastedAt: integer('tasted_at').notNull(),
    flavorNotes: text('flavor_notes').notNull().default(''),
    notes: text('notes').notNull().default(''),
    imagePath: text('image_path'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [index('coffee_logs_tasted_at_idx').on(table.tastedAt)]
)

export const phaseRules = sqliteTable('phase_rules', {
  id: text('id').primaryKey(),
  roastLevel: text('roast_level').notNull(),
  restMinDays: integer('rest_min_days').notNull().default(2),
  restMaxDays: integer('rest_max_days').notNull().default(5),
  peakStartDay: integer('peak_start_day').notNull().default(5),
  peakEndDay: integer('peak_end_day').notNull().default(21),
  declineStartDay: integer('decline_start_day').notNull().default(21),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  updatedAt: integer('updated_at').notNull()
})

/** 只同步提醒**意图**：哪包豆、什么时机、什么时候响。系统通知标识属于设备本地。 */
export const phaseReminders = sqliteTable(
  'phase_reminders',
  {
    id: text('id').primaryKey(),
    beanId: text('bean_id')
      .notNull()
      .references(() => beans.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    fireDate: integer('fire_date').notNull(),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: integer('created_at').notNull()
  },
  (table) => [index('reminders_bean_idx').on(table.beanId)]
)

export const records = sqliteTable(
  'records',
  {
    id: text('id').primaryKey(),
    carrier: text('carrier').notNull(),
    title: text('title').notNull().default(''),
    note: text('note').notNull().default(''),
    urlString: text('url_string').notNull().default(''),
    canonicalUrl: text('canonical_url'),
    provider: text('provider').notNull().default('generic'),
    platformContentId: text('platform_content_id'),
    sourceName: text('source_name').notNull().default(''),
    authorName: text('author_name').notNull().default(''),
    summary: text('summary').notNull().default(''),
    mediaPath: text('media_path'),
    previewPath: text('preview_path'),
    thumbnailUrlString: text('thumbnail_url_string'),
    metadataStatus: text('metadata_status').notNull().default('idle'),
    contentKind: text('content_kind').notNull().default(''),
    linkPage: integer('link_page').notNull().default(1),
    repositoryStars: integer('repository_stars'),
    repositoryForks: integer('repository_forks'),
    repositoryIssues: integer('repository_issues'),
    repositoryLicense: text('repository_license'),
    repositoryLanguage: text('repository_language'),
    isSample: integer('is_sample', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [index('records_created_idx').on(table.createdAt), index('records_carrier_idx').on(table.carrier)]
)


/**
 * Desktop 本地派生元数据——**不进同步指纹**。
 *
 * records 表里同名的那些列属于 iOS 同步数据（iOS 自己的抓取结果）或桌面用户
 * 编辑，参与 iOS ↔ Desktop 的 fingerprint；这里存的是 Desktop 单方抓取、
 * 只用于展示的信息。两者在 `toRecordItem()` 里按「iOS/用户优先，本地派生补空」
 * 组装。
 */
export const recordMetadata = sqliteTable('record_metadata', {
  recordId: text('record_id')
    .primaryKey()
    .references(() => records.id, { onDelete: 'cascade' }),
  /** 抓取时的 URL：与 records.url_string 不一致即整行作废 */
  urlString: text('url_string').notNull().default(''),
  provider: text('provider').notNull().default('generic'),
  contentId: text('content_id'),
  canonicalUrl: text('canonical_url'),
  title: text('title'),
  description: text('description'),
  thumbnailUrl: text('thumbnail_url'),
  sourceName: text('source_name'),
  authorName: text('author_name'),
  repositoryLanguage: text('repository_language'),
  repositoryStars: integer('repository_stars'),
  repositoryForks: integer('repository_forks'),
  repositoryLicense: text('repository_license'),
  status: text('status').notNull().default('idle'),
  errorMessage: text('error_message'),
  fetchedAt: integer('fetched_at').notNull().default(0)
})

export const recordTags = sqliteTable(
  'record_tags',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (table) => [uniqueIndex('record_tags_name_idx').on(table.name)]
)

/** 多对多关系表：一条记录可以有多个标签，一个标签可以挂多条记录。 */
export const recordTagLinks = sqliteTable(
  'record_tag_links',
  {
    recordId: text('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    tagId: text('tag_id')
      .notNull()
      .references(() => recordTags.id, { onDelete: 'cascade' })
  },
  (table) => [primaryKey({ columns: [table.recordId, table.tagId] })]
)

export const canvases = sqliteTable('canvases', {
  id: text('id').primaryKey(),
  name: text('name').notNull().default(''),
  note: text('note').notNull().default(''),
  isSample: integer('is_sample', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull()
})

export const canvasNodes = sqliteTable(
  'canvas_nodes',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id')
      .notNull()
      .references(() => canvases.id, { onDelete: 'cascade' }),
    recordId: text('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    positionX: real('position_x').notNull().default(0),
    positionY: real('position_y').notNull().default(0),
    width: real('width').notNull().default(240),
    height: real('height').notNull().default(180),
    zIndex: integer('z_index').notNull().default(0),
    annotation: text('annotation').notNull().default(''),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [
    index('nodes_canvas_idx').on(table.canvasId),
    index('nodes_record_idx').on(table.recordId),
    uniqueIndex('nodes_canvas_record_idx').on(table.canvasId, table.recordId)
  ]
)

/**
 * 手绘笔迹：点集是世界坐标 `[x0,y0,x1,y1,…]` 的 JSON。
 * Phase 1 只建表与结构，编辑工具在 Phase 4——iOS 端**还没有**对应渲染，
 * 不要对外声称两端都能看到笔迹。
 */
export const canvasStrokes = sqliteTable(
  'canvas_strokes',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id')
      .notNull()
      .references(() => canvases.id, { onDelete: 'cascade' }),
    toolType: text('tool_type').notNull().default('pen'),
    points: text('points').notNull().default('[]'),
    color: text('color').notNull().default('#3b2b22'),
    width: real('width').notNull().default(2),
    opacity: real('opacity').notNull().default(1),
    zIndex: integer('z_index').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [index('strokes_canvas_idx').on(table.canvasId)]
)

export const canvasNotes = sqliteTable(
  'canvas_notes',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id')
      .notNull()
      .references(() => canvases.id, { onDelete: 'cascade' }),
    title: text('title').notNull().default(''),
    body: text('body').notNull().default(''),
    color: text('color').notNull().default('#f6f2df'),
    positionX: real('position_x').notNull().default(0),
    positionY: real('position_y').notNull().default(0),
    width: real('width').notNull().default(220),
    height: real('height').notNull().default(180),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [index('notes_canvas_idx').on(table.canvasId)]
)

/**
 * 画布节点之间的关联边（Desktop-only，同 canvasNote 模式）。
 * 两端由应用层规范化成字典序（from < to），保证同一对节点只有一条边；
 * 关系类型是短标签（related / same-source / references …），由 AI 或后续 UI 给。
 */
export const canvasEdges = sqliteTable(
  'canvas_edges',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id')
      .notNull()
      .references(() => canvases.id, { onDelete: 'cascade' }),
    fromNodeId: text('from_node_id')
      .notNull()
      .references(() => canvasNodes.id, { onDelete: 'cascade' }),
    toNodeId: text('to_node_id')
      .notNull()
      .references(() => canvasNodes.id, { onDelete: 'cascade' }),
    relationshipType: text('relationship_type').notNull().default('related'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [
    index('edges_canvas_idx').on(table.canvasId),
    uniqueIndex('edges_pair_idx').on(table.canvasId, table.fromNodeId, table.toNodeId)
  ]
)

/**
 * 全局 Record ↔ Record 知识关系（Knowledge Network P0）。
 *
 * 与 Canvas 解耦：两端直接指向 records，不依赖 canvas_nodes / canvas_edges；
 * 删画布或节点不影响本表。`canvas_edges` 仍是画布展示层的连线，两套不互转。
 *
 * 约束与 Migration 21 的 DDL 一一对应：自关联、类型、状态、来源、非空原因
 * 五条 CHECK，加上 `(source, target, relationship_type)` 唯一索引。
 * 对称关系由仓储写入边界规范化端点；有向关系保留原始方向。
 */
export const recordRelations = sqliteTable(
  'record_relations',
  {
    id: text('id').primaryKey(),
    sourceRecordId: text('source_record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    targetRecordId: text('target_record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    relationshipType: text('relationship_type').notNull(),
    status: text('status').notNull().default('proposed'),
    source: text('source').notNull(),
    reason: text('reason').notNull(),
    /** JSON 数组（RelationEvidence[]）；NULL = 没有证据。 */
    evidenceJson: text('evidence_json'),
    /** MCP 客户端 id；刻意不设外键（撤销客户端不销毁知识资产）。 */
    createdByClientId: text('created_by_client_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    reviewedAt: integer('reviewed_at')
  },
  (table) => [
    index('record_relations_source_idx').on(table.sourceRecordId),
    index('record_relations_target_idx').on(table.targetRecordId),
    index('record_relations_status_idx').on(table.status),
    uniqueIndex('record_relations_pair_type_uidx').on(
      table.sourceRecordId,
      table.targetRecordId,
      table.relationshipType
    ),
    check('record_relations_no_self', sql`${table.sourceRecordId} <> ${table.targetRecordId}`),
    check(
      'record_relations_type',
      sql`${table.relationshipType} in ('references','supports','produces','validates','contradicts','related_to')`
    ),
    check('record_relations_status', sql`${table.status} in ('proposed','confirmed','rejected')`),
    check('record_relations_source', sql`${table.source} in ('agent','user')`),
    check(
      'record_relations_reason',
      sql`length(trim(${table.reason}, char(9) || char(10) || char(13) || ' ')) > 0`
    ),
    check(
      'record_relations_evidence',
      sql`${table.evidenceJson} is null or json_valid(${table.evidenceJson})`
    )
  ]
)

/** 同步元数据：每条可同步实体一行。 */
export const syncMeta = sqliteTable(
  'sync_meta',
  {
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    revision: integer('revision').notNull().default(1),
    originDeviceId: text('origin_device_id').notNull(),
    modifiedAt: integer('modified_at').notNull(),
    operationId: text('operation_id').notNull(),
    deletedAt: integer('deleted_at')
  },
  (table) => [primaryKey({ columns: [table.entityType, table.entityId] }), index('sync_meta_rev_idx').on(table.revision)]
)

/** 写入日志：增量同步就靠它，一张表改一次留一条。 */
export const changeLog = sqliteTable(
  'change_log',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    operation: text('operation').notNull(),
    revision: integer('revision').notNull(),
    payload: text('payload'),
    deviceId: text('device_id').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (table) => [index('change_log_entity_idx').on(table.entityType, table.entityId)]
)

/** 已配对设备。token 只存哈希，原文只在配对响应里出现一次。 */
export const devices = sqliteTable(
  'devices',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    publicKey: text('public_key').notNull().default(''),
    tokenHash: text('token_hash').notNull(),
    pairedAt: integer('paired_at').notNull(),
    lastSeenAt: integer('last_seen_at'),
    lastSyncAt: integer('last_sync_at'),
    revokedAt: integer('revoked_at')
  },
  (table) => [uniqueIndex('devices_token_idx').on(table.tokenHash)]
)

/** 本地键值：deviceId、迁移记录等。 */
export const localState = sqliteTable('local_state', {
  key: text('key').primaryKey(),
  value: text('value').notNull()
})

// MARK: - MCP 接入（migration 007）

/**
 * MCP 客户端授权。只存 token 的 SHA-256；明文只在创建响应里出现一次。
 * `scopes` 是 JSON 数组字符串（如 `["records:read","canvas:write"]`），
 * 写入前用 `MCP_SCOPES` 校验，未知 scope 直接拒绝。
 */
export const mcpClients = sqliteTable(
  'mcp_clients',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    scopes: text('scopes').notNull().default('[]'),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
    revokedAt: integer('revoked_at')
  },
  (table) => [uniqueIndex('mcp_clients_token_idx').on(table.tokenHash)]
)

/**
 * MCP 写调用审计。**不记**请求参数原文、记录正文、token、文件路径。
 * 撤销客户端不删除历史（client_id 只是文本引用，无外键）。
 */
export const mcpOperationLog = sqliteTable(
  'mcp_operation_log',
  {
    id: text('id').primaryKey(),
    clientId: text('client_id').notNull(),
    toolName: text('tool_name').notNull(),
    entityType: text('entity_type'),
    entityId: text('entity_id'),
    success: integer('success', { mode: 'boolean' }).notNull(),
    errorCode: text('error_code'),
    idempotencyKey: text('idempotency_key'),
    createdAt: integer('created_at').notNull()
  },
  (table) => [index('mcp_oplog_client_idx').on(table.clientId, table.createdAt)]
)

/**
 * 幂等键：(client_id, idempotency_key) 唯一。
 * 只存请求摘要（sha256 规范化参数）——不存完整私人正文。
 * 同键同摘要 → 返回原实体；同键不同摘要 → IDEMPOTENCY_KEY_REUSE。
 */
export const mcpIdempotency = sqliteTable(
  'mcp_idempotency',
  {
    clientId: text('client_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    requestDigest: text('request_digest').notNull(),
    toolName: text('tool_name').notNull(),
    entityType: text('entity_type'),
    entityId: text('entity_id'),
    createdAt: integer('created_at').notNull()
  },
  (table) => [primaryKey({ columns: [table.clientId, table.idempotencyKey] })]
)

/**
 * Remote MCP **写入提案**的状态记录（L2 持久幂等，migration 021）。
 *
 * 与 `mcp_idempotency` 的分工：
 * - `mcp_idempotency` 是 **Local 请求级**幂等，键由客户端提供（`(client_id, key)`）；
 * - 本表是 **Remote 提案级**幂等，键是 Desktop 自己生成的 `proposal_id`。
 *
 * 为什么 `proposal_id` 直接做主键（方案 A）：它是这张表唯一的业务身份，
 * 另造一个内部 id 只会多一层 join，且必须再加 `proposal_id UNIQUE` 才能
 * 防重复插入——同一件事两列约束不如一列主键。**唯一性由数据库保证，
 * 不靠应用层先查后写。**
 *
 * 只存 `params_digest` / `result_digest`（sha256），**不存正文与完整参数**：
 * 幂等需要的是「是不是同一次操作」，不是把用户内容再存一份。
 */
export const mcpWriteOperations = sqliteTable(
  'mcp_write_operations',
  {
    proposalId: text('proposal_id').primaryKey(),
    grantId: text('grant_id').notNull(),
    clientId: text('client_id').notNull(),
    toolName: text('tool_name').notNull(),
    paramsDigest: text('params_digest').notNull(),
    /** pending_approval | approved | executing | succeeded | failed | rejected | expired | outcome_unknown */
    status: text('status').notNull(),
    entityType: text('entity_type'),
    entityId: text('entity_id'),
    resultDigest: text('result_digest'),
    /**
     * 最后一层拒绝/失败时的稳定错误码（P2-B2B-2，migration 22）。
     * CHECK 由 migration SQL 建立；未失败为 null，终态行不再清空它。
     */
    lastErrorCode: text('last_error_code'),
    /**
     * 提案被**失效**的原因（P2-B2B-3.2，migration 23）。
     *
     * 与 `last_error_code` 分工不同：那个记录「执行时如何失败」，这个记录
     * 「谁在什么时候把还没执行的提案作废」。一行最多有其中一个。
     */
    invalidationReason: text('invalidation_reason'),
    /**
     * 业务层对「这次到底新建了实体还是复用既有实体」的**确定结论**
     * （P2-B2B-4.2，migration 24）。
     *
     * 只有需要区分的工具才写：`create_tag` 同名复用是合法成功，但 AI 必须
     * 知道「没产生新标签」。无此概念的工具（create_record/update_record）
     * 保持 null，不做伪枚举。
     */
    resultKind: text('result_kind'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    /** 毫秒时间戳；null 表示不过期（例如已进入终态的行）。 */
    expiresAt: integer('expires_at')
  },
  (table) => [
    // 仅用于「相似内容提示」的窗口查询，**不是**唯一约束。
    index('mcp_write_ops_window_idx').on(
      table.grantId,
      table.toolName,
      table.paramsDigest,
      table.createdAt
    ),
    index('mcp_write_ops_status_idx').on(table.status, table.updatedAt)
  ]
)

export const syncBaseline = sqliteTable('sync_baseline', {
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  fingerprint: text('fingerprint').notNull(),
  syncedAt: integer('synced_at').notNull()
}, (table) => [primaryKey({ columns: [table.entityType, table.entityId] })])

export const syncConflicts = sqliteTable('sync_conflicts', {
  id: text('id').primaryKey(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  localFingerprint: text('local_fingerprint').notNull(),
  remoteFingerprint: text('remote_fingerprint').notNull(),
  remotePayload: text('remote_payload').notNull(),
  createdAt: integer('created_at').notNull()
})

export const schema = {
  beans,
  brews,
  tastings,
  phaseRules,
  phaseReminders,
  records,
  recordMetadata,
  recordTags,
  recordTagLinks,
  canvases,
  canvasNodes,
  canvasStrokes,
  canvasNotes,
  syncMeta,
  devices,
  syncBaseline,
  syncConflicts,
  changeLog,
  localState,
  mcpClients,
  mcpOperationLog,
  mcpIdempotency,
  mcpWriteOperations
}


// MARK: - Work Context（migration 008）

/**
 * 持续工作上下文：只存元信息（目标 / 进度 / 下一步），业务内容通过
 * work_context_resources 引用现有实体 ID。不进 change_log / iOS 同步。
 */
export const workContexts = sqliteTable(
  'work_contexts',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    goal: text('goal').notNull().default(''),
    summary: text('summary').notNull().default(''),
    nextStep: text('next_step').notNull().default(''),
    status: text('status').notNull().default('active'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    lastActivityAt: integer('last_activity_at').notNull()
  },
  (table) => [
    index('work_contexts_status_idx').on(table.status),
    index('work_contexts_last_activity_idx').on(table.lastActivityAt)
  ]
)

/**
 * 上下文 ↔ 资源关联：record / canvas 存实体 ID，url 存规范化 HTTP(S) 地址。
 * UNIQUE 约束保证同一上下文不重复关联同一资源；Record/Canvas 被删除后
 * 由 Service 在读取时清理失效关联（prune-on-read）。
 */
export const workContextResources = sqliteTable(
  'work_context_resources',
  {
    id: text('id').primaryKey(),
    workContextId: text('work_context_id')
      .notNull()
      .references(() => workContexts.id, { onDelete: 'cascade' }),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id').notNull(),
    role: text('role').notNull().default('reference'),
    note: text('note').notNull().default(''),
    createdAt: integer('created_at').notNull()
  },
  (table) => [
    index('work_context_resources_context_idx').on(table.workContextId),
    uniqueIndex('work_context_resources_unique_idx').on(
      table.workContextId,
      table.resourceType,
      table.resourceId
    )
  ]
)

// MARK: - Personal Direction（migration 9）
//
// 三层：现状 → 方向 → 阶段。与 Work Context 同为 Desktop 本地数据，
// 不进 change_log / iOS 同步。

/**
 * 我的现状。**每次确认生成一个新版本**，旧的 confirmed 转 archived——
 * 「我去年怎么描述自己」因此可查，不被覆盖。同一时刻最多一条 confirmed。
 */
export const currentStates = sqliteTable(
  'current_states',
  {
    id: text('id').primaryKey(),
    summary: text('summary').notNull().default(''),
    workStatus: text('work_status').notNull().default(''),
    capabilities: text('capabilities').notNull().default(''),
    ongoing: text('ongoing').notNull().default(''),
    capacity: text('capacity').notNull().default(''),
    constraints: text('constraints').notNull().default(''),
    other: text('other').notNull().default(''),
    /** draft | confirmed | archived */
    status: text('status').notNull().default('draft'),
    /** user | agent —— 来源可追溯，Agent 写的永远是 draft */
    source: text('source').notNull().default('user'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [index('current_states_status_idx').on(table.status, table.updatedAt)]
)

/** 长期方向：用户自己定义的「希望成为的样子」，不折算成分数。 */
export const directions = sqliteTable(
  'directions',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    motivation: text('motivation').notNull().default(''),
    timeHorizon: text('time_horizon').notNull().default(''),
    /** JSON 字符串数组：可观察的结果。 */
    outcomes: text('outcomes').notNull().default('[]'),
    constraints: text('constraints').notNull().default(''),
    /** proposed | active | paused | achieved | dropped */
    status: text('status').notNull().default('proposed'),
    source: text('source').notNull().default('user'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [index('directions_status_idx').on(table.status, table.updatedAt)]
)

/**
 * 阶段目标：把方向切成可验证的一段。
 * 同一方向同一时刻只保留一个 active——「当前阶段」是单数，其余自动转 paused，
 * 阶段序列因此不会被多个「当前」撕开。
 */
export const stageGoals = sqliteTable(
  'stage_goals',
  {
    id: text('id').primaryKey(),
    directionId: text('direction_id')
      .notNull()
      .references(() => directions.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    goal: text('goal').notNull().default(''),
    expectedOutcome: text('expected_outcome').notNull().default(''),
    completionCriteria: text('completion_criteria').notNull().default(''),
    timeHorizon: text('time_horizon').notNull().default(''),
    obstacles: text('obstacles').notNull().default(''),
    /** 关联的持续工作；Work Context 被删时置空而不是连带删阶段。 */
    workContextId: text('work_context_id').references(() => workContexts.id, {
      onDelete: 'set null'
    }),
    /** proposed | active | paused | completed | revised */
    status: text('status').notNull().default('proposed'),
    source: text('source').notNull().default('user'),
    sortOrder: integer('sort_order').notNull().default(0),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [
    index('stage_goals_direction_idx').on(table.directionId, table.sortOrder),
    index('stage_goals_status_idx').on(table.status)
  ]
)

/**
 * Multi-AI 讨论（AI Workspace Phase 1）。
 *
 * 一次「同时提问」是一个 conversation：用户问题一条、每个平台回答各一条。
 * 只记录页面真实显示出来的内容与执行状态——不存 Cookie、不存凭据、
 * 不存任何能拿到登录态的东西。provider 标来源，账号标识留空位给多账号阶段。
 */
export const aiConversations = sqliteTable(
  'ai_conversations',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull().default(''),
    /** 发起时的问题文本；也是 UI 列表的主显示。 */
    prompt: text('prompt').notNull(),
    /** participating 平台，如 'chatgpt,claude'——列表页不用 join 就能标来源。 */
    providers: text('providers').notNull().default(''),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [index('ai_conversations_created_idx').on(table.createdAt)]
)

export const aiMessages = sqliteTable(
  'ai_messages',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id')
      .notNull()
      .references(() => aiConversations.id, { onDelete: 'cascade' }),
    /** chatgpt | claude | user */
    provider: text('provider').notNull(),
    /** 预留给同一平台多账号；本阶段恒为空串。 */
    accountId: text('account_id').notNull().default(''),
    /** user | assistant */
    role: text('role').notNull(),
    content: text('content').notNull().default(''),
    /** completed | failed | timeout | cancelled | empty —— 回答落库时的执行结果 */
    status: text('status').notNull().default('completed'),
    /** 失败原因等；不存凭据。 */
    metadata: text('metadata').notNull().default(''),
    createdAt: integer('created_at').notNull()
  },
  (table) => [index('ai_messages_conversation_idx').on(table.conversationId, table.createdAt)]
)

/**
 * 圆桌自由布局：每个成员面板在圆桌
 * 工作区里的位置 / 尺寸 / 层级。坐标是工作区局部坐标，恢复时按工作区
 * 尺寸 clamp。tabId 唯一身份；圆桌关闭布局保留，标签关闭时清理对应行。
 */
export const roundtablePanels = sqliteTable(
  'roundtable_panels',
  {
    roundtableId: text('roundtable_id').notNull(),
    tabId: text('tab_id').notNull(),
    url: text('url').notNull().default(''),
    x: integer('x').notNull(),
    y: integer('y').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    zIndex: integer('z_index').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [primaryKey({ columns: [table.roundtableId, table.tabId] })]
)

// MARK: - AI Card Workspace Bridge（migration 12）

/**
 * 本地工作区授权登记（AI Card Workspace Bridge，Phase 1）。**只进本地库**：
 * 不进 change_log、不进 iOS 同步。「授权」只是登记——删除登记绝不删除
 * 真实文件夹，也绝不授予渲染层任意文件系统访问。
 */
export const localWorkspaces = sqliteTable(
  'local_workspaces',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    /** realpath 规范化后的绝对路径；唯一索引是重复登记的 DB 层兜底。 */
    absolutePath: text('absolute_path').notNull(),
    platform: text('platform').notNull().default(''),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [uniqueIndex('local_workspaces_path_idx').on(table.absolutePath)]
)

/**
 * 卡片绑定：tabId → workspaceId。**刻意不设 ON DELETE CASCADE**：删除
 * 工作区授权后绑定行保留成悬空引用，卡片读到 join 不上的绑定就显示
 * 「绑定失效」（规格 §5.6），而不是悄悄回到未绑定。
 */
export const cardWorkspaceBindings = sqliteTable(
  'card_workspace_bindings',
  {
    tabId: text('tab_id').primaryKey(),
    /** 刻意无外键：删除授权后保留悬空引用，UI 显示「绑定失效」。 */
    workspaceId: text('workspace_id').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [index('card_workspace_bindings_workspace_idx').on(table.workspaceId)]
)

// MARK: - AI Reply Intelligence（migration 13）

/**
 * 用户主动交接的 AI 回复。**只进本地库**：来源是「用户复制 /
 * 粘贴 + 明确导入」——没有后台监听、没有 DOM 轮询、没有自动提取。
 * workspace_id 刻意无外键：工作区删除后回复保留，草稿显示「待绑定」。
 */
export const capturedReplies = sqliteTable(
  'captured_replies',
  {
    id: text('id').primaryKey(),
    providerId: text('provider_id').notNull().default(''),
    providerName: text('provider_name').notNull().default(''),
    sourceUrl: text('source_url').notNull().default(''),
    sourceTitle: text('source_title').notNull().default(''),
    tabId: text('tab_id').notNull().default(''),
    workspaceId: text('workspace_id'),
    /** clipboard_import | manual_paste —— 都是用户明确触发。 */
    captureMethod: text('capture_method').notNull().default('manual_paste'),
    rawContent: text('raw_content').notNull(),
    capturedAt: integer('captured_at').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (table) => [index('captured_replies_captured_idx').on(table.capturedAt)]
)

/**
 * 解析分段：categories 是 JSON 字符串数组（多标签）。start/end_offset
 * 指向 raw_content 原文偏移——分类结果永远能回到原始上下文。
 * user_edited 后解析器永不再覆盖。
 */
export const replySegments = sqliteTable(
  'reply_segments',
  {
    id: text('id').primaryKey(),
    replyId: text('reply_id')
      .notNull()
      .references(() => capturedReplies.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    categories: text('categories').notNull().default('[]'),
    content: text('content').notNull(),
    startOffset: integer('start_offset').notNull().default(0),
    endOffset: integer('end_offset').notNull().default(0),
    confidence: real('confidence').notNull().default(0),
    reason: text('reason').notNull().default(''),
    userEdited: integer('user_edited', { mode: 'boolean' }).notNull().default(false)
  },
  (table) => [index('reply_segments_reply_idx').on(table.replyId, table.sequence)]
)

/**
 * 操作任务草稿：**只是草稿**——没有执行通道，status 从 draft 起步、
 * requires_approval 恒 true。payload 是 JSON（命令 / 代码块 / 文件路径候选）。
 */
export const actionDrafts = sqliteTable(
  'action_drafts',
  {
    id: text('id').primaryKey(),
    replyId: text('reply_id')
      .notNull()
      .references(() => capturedReplies.id, { onDelete: 'cascade' }),
    /** 段被删时置空（草稿保留），来源回复仍在。 */
    segmentId: text('segment_id').references(() => replySegments.id, { onDelete: 'set null' }),
    workspaceId: text('workspace_id'),
    actionType: text('action_type').notNull().default('operation'),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    payload: text('payload').notNull().default('{}'),
    workingDirectory: text('working_directory').notNull().default(''),
    riskLevel: text('risk_level').notNull().default('normal'),
    requiresApproval: integer('requires_approval', { mode: 'boolean' }).notNull().default(true),
    status: text('status').notNull().default('draft'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [index('action_drafts_reply_idx').on(table.replyId)]
)

// MARK: - Agent Journey（migration 014）
//
// 一次 Agent 任务的执行历程。**Desktop 本地数据**：不进 change_log、不进 iOS
// 同步（与 Work Context / Personal Direction 同一惯例）。
//
// 四条与既有表不同的设计：
// 1. `source_client_id` **不设外键**——撤销/删除 MCP Client 绝不能连带删除
//    用户的历史资产（与 `mcp_operation_log.client_id` 同一取舍）。
// 2. `work_context_id` 用 `ON DELETE SET NULL`——删项目保留个人历史。
// 3. 事件顺序的唯一真相是 `sequence`；`occurred_at` 只是 Agent 声称的时间。
// 4. `workspace_id` 同样 `ON DELETE SET NULL`——删授权不删历史。

/**
 * 一次具体的 Agent 任务历程。一个 Work Context 可以关联多次 Journey，
 * Journey 也可以独立存在（`work_context_id` 可空）。
 *
 * `workspace_id`：一个 Journey 同一时刻至多关联一个**已登记**
 * 的 Local Workspace，用于后续在授权范围内观察工作区变化。MCP 侧只收
 * UUID、绝不收路径；删工作区登记时列自动置空，Journey 与它的历史证据保留。
 */
export const agentJourneys = sqliteTable(
  'agent_journeys',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    goal: text('goal').notNull().default(''),
    /** created / running / paused / failed / completed / cancelled / abandoned */
    status: text('status').notNull().default('created'),
    /** `mcp_clients.id`，**无外键**：撤销客户端不删除个人历史。 */
    sourceClientId: text('source_client_id').notNull(),
    /** Agent 自报元数据，不参与任何身份判定。 */
    sourceAgent: text('source_agent').notNull().default(''),
    model: text('model').notNull().default(''),
    workContextId: text('work_context_id').references(() => workContexts.id, {
      onDelete: 'set null'
    }),
    /** `local_workspaces.id`，`ON DELETE SET NULL`——删授权不删个人历史。 */
    workspaceId: text('workspace_id').references(() => localWorkspaces.id, {
      onDelete: 'set null'
    }),
    createdAt: integer('created_at').notNull(),
    /** 首次进入 running 时写入；此前为 null。 */
    startedAt: integer('started_at'),
    updatedAt: integer('updated_at').notNull(),
    /** 只有显式完成时写入；completed_at 为 null 即未完成。 */
    completedAt: integer('completed_at'),
    /** workflow_summary（默认）/ conversation_capture / detailed_capture */
    captureMode: text('capture_mode').notNull().default('workflow_summary'),
    schemaVersion: integer('schema_version').notNull().default(1)
  },
  (table) => [
    index('agent_journeys_status_idx').on(table.status, table.updatedAt),
    index('agent_journeys_work_context_idx').on(table.workContextId),
    index('agent_journeys_workspace_idx').on(table.workspaceId),
    index('agent_journeys_source_client_idx').on(table.sourceClientId)
  ]
)

/**
 * 一次重要的过程记录。事实字段创建后不可覆盖（更新接口只接受 `status`）。
 *
 * `UNIQUE(journey_id, sequence)` 是顺序兜底；`UNIQUE(journey_id,
 * source_client_id, idempotency_key)` 是事件级重复提交兜底——两者都不承担
 * MCP 请求级重放职责（那是 `mcp_idempotency` 的事）。
 */
export const agentJourneyEvents = sqliteTable(
  'agent_journey_events',
  {
    id: text('id').primaryKey(),
    journeyId: text('journey_id')
      .notNull()
      .references(() => agentJourneys.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    eventType: text('event_type').notNull(),
    role: text('role').notNull().default('agent'),
    status: text('status').notNull().default('completed'),
    /** v1 只接受 agent_reported。 */
    evidenceLevel: text('evidence_level').notNull().default('agent_reported'),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    content: text('content').notNull().default(''),
    reason: text('reason').notNull().default(''),
    sourceClientId: text('source_client_id').notNull(),
    sourceAgent: text('source_agent').notNull().default(''),
    model: text('model').notNull().default(''),
    attemptId: text('attempt_id'),
    /** 结构性父子归属；关联事件被删时置空（内容优先，链接可断）。 */
    parentEventId: text('parent_event_id').references(
      (): AnySQLiteColumn => agentJourneyEvents.id,
      { onDelete: 'set null' }
    ),
    idempotencyKey: text('idempotency_key').notNull(),
    occurredAt: integer('occurred_at').notNull(),
    receivedAt: integer('received_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    /** 可选扩展，Zod `.strict()` + schema_version；不参与查询。 */
    metadata: text('metadata')
  },
  (table) => [
    uniqueIndex('agent_journey_events_seq_uidx').on(table.journeyId, table.sequence),
    uniqueIndex('agent_journey_events_idem_uidx').on(
      table.journeyId,
      table.sourceClientId,
      table.idempotencyKey
    ),
    index('agent_journey_events_type_idx').on(table.journeyId, table.eventType),
    index('agent_journey_events_attempt_idx').on(table.journeyId, table.attemptId)
  ]
)

/**
 * 事件间的**业务关系**（与 `parent_event_id` 的结构性归属不同，不互相镜像）。
 * 两端都属于同一 Journey 由 Service 校验，`journey_id` 参与唯一索引兜底。
 */
export const agentJourneyEdges = sqliteTable(
  'agent_journey_edges',
  {
    id: text('id').primaryKey(),
    journeyId: text('journey_id')
      .notNull()
      .references(() => agentJourneys.id, { onDelete: 'cascade' }),
    fromEventId: text('from_event_id')
      .notNull()
      .references(() => agentJourneyEvents.id, { onDelete: 'cascade' }),
    toEventId: text('to_event_id')
      .notNull()
      .references(() => agentJourneyEvents.id, { onDelete: 'cascade' }),
    /** depends_on / branch_from / revises / retries */
    relationshipType: text('relationship_type').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (table) => [
    uniqueIndex('agent_journey_edges_uidx').on(
      table.journeyId,
      table.fromEventId,
      table.toEventId,
      table.relationshipType
    ),
    index('agent_journey_edges_from_idx').on(table.fromEventId),
    index('agent_journey_edges_to_idx').on(table.toEventId)
  ]
)

/**
 * 节点摆位（**纯展示层**）：拖动只写这张表，永不改变 `sequence` 与业务 Edge。
 * 只存用户手动覆盖项，算法默认值不落库。
 */
export const agentJourneyLayouts = sqliteTable(
  'agent_journey_layouts',
  {
    id: text('id').primaryKey(),
    journeyId: text('journey_id')
      .notNull()
      .references(() => agentJourneys.id, { onDelete: 'cascade' }),
    eventId: text('event_id')
      .notNull()
      .references(() => agentJourneyEvents.id, { onDelete: 'cascade' }),
    positionX: real('position_x').notNull().default(0),
    positionY: real('position_y').notNull().default(0),
    width: real('width').notNull().default(240),
    height: real('height').notNull().default(140),
    zIndex: integer('z_index').notNull().default(0),
    collapsed: integer('collapsed', { mode: 'boolean' }).notNull().default(false),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [uniqueIndex('agent_journey_layouts_uidx').on(table.journeyId, table.eventId)]
)

/**
 * Journey 在**某块画布**上的摆位（migration 015）。
 *
 * 与 `agent_journey_layouts`（迁移 14）的区别：这张表带 `canvas_id`，
 * 同一条 Journey 放进两块画布时各自保存位置——不能共用全局绝对坐标。
 *
 * 一张表两种行：
 * - `eventId === null` → Journey Group 分组行（整组位置/尺寸/折叠）
 * - `eventId !== null` → 组内事件节点行
 * 两个部分唯一索引分别约束分组与事件，避免 SQLite 里 NULL 不参与唯一性。
 *
 * 纯展示层：拖动只写这张表，**永不**改 `sequence`、`agent_journey_edges`
 * 或 `journey_record_links`。不进 change_log / iOS 同步。
 */
export const canvasJourneyPlacements = sqliteTable(
  'canvas_journey_placements',
  {
    id: text('id').primaryKey(),
    canvasId: text('canvas_id')
      .notNull()
      .references(() => canvases.id, { onDelete: 'cascade' }),
    journeyId: text('journey_id')
      .notNull()
      .references(() => agentJourneys.id, { onDelete: 'cascade' }),
    /** null = 分组行；非空 = 组内事件节点行。 */
    eventId: text('event_id').references((): AnySQLiteColumn => agentJourneyEvents.id, {
      onDelete: 'cascade'
    }),
    positionX: real('position_x').notNull().default(0),
    positionY: real('position_y').notNull().default(0),
    width: real('width').notNull().default(240),
    height: real('height').notNull().default(140),
    zIndex: integer('z_index').notNull().default(0),
    collapsed: integer('collapsed', { mode: 'boolean' }).notNull().default(false),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [
    uniqueIndex('canvas_journey_group_uidx')
      .on(table.canvasId, table.journeyId)
      .where(sql`${table.eventId} is null`),
    uniqueIndex('canvas_journey_event_uidx')
      .on(table.canvasId, table.eventId)
      .where(sql`${table.eventId} is not null`),
    index('canvas_journey_placements_canvas_idx').on(table.canvasId),
    index('canvas_journey_placements_journey_idx').on(table.journeyId)
  ]
)

/**
 * Journey Event ↔ 普通 Record 的**跨记录关系**（migration 015）。
 *
 * 归属 **Agent Journey 领域**而非 Canvas 展示层：两端与画布无关，画布只是
 * 发现入口；未来 MCP 复用要在读 Journey 时一并读到；删画布不得销毁知识关系。
 *
 * `relationship_type` ∈ references / supports / produces / validates / related_to。
 * 外键全 CASCADE：删事件、删记录、删 Journey 都连带删关系，但**删关系本身
 * 绝不删**事件或记录。
 */
export const journeyRecordLinks = sqliteTable(
  'journey_record_links',
  {
    id: text('id').primaryKey(),
    journeyId: text('journey_id')
      .notNull()
      .references(() => agentJourneys.id, { onDelete: 'cascade' }),
    eventId: text('event_id')
      .notNull()
      .references(() => agentJourneyEvents.id, { onDelete: 'cascade' }),
    recordId: text('record_id')
      .notNull()
      .references(() => records.id, { onDelete: 'cascade' }),
    relationshipType: text('relationship_type').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [
    uniqueIndex('journey_record_links_uidx').on(
      table.eventId,
      table.recordId,
      table.relationshipType
    ),
    index('journey_record_links_journey_idx').on(table.journeyId),
    index('journey_record_links_record_idx').on(table.recordId)
  ]
)

/**
 * 用户在 Journey 上沉淀的**个人笔记**（migration 015）。
 *
 * `eventId === null` → Journey 级笔记；非空 → Event 级笔记。
 * **不复用 `canvas_notes`**：那张表 `canvas_id NOT NULL` 且带位置/颜色，
 * 生命周期绑画布，删画布会连带销毁用户经验。这里只存内容，与画布解耦，
 * local-first，不进 change_log / iOS 同步。
 *
 * 与 Agent 原始事件**完全分离**：改笔记绝不写 `agent_journey_events`。
 */
export const agentJourneyNotes = sqliteTable(
  'agent_journey_notes',
  {
    id: text('id').primaryKey(),
    journeyId: text('journey_id')
      .notNull()
      .references(() => agentJourneys.id, { onDelete: 'cascade' }),
    eventId: text('event_id').references((): AnySQLiteColumn => agentJourneyEvents.id, {
      onDelete: 'cascade'
    }),
    body: text('body').notNull().default(''),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [
    index('agent_journey_notes_journey_idx').on(table.journeyId),
    index('agent_journey_notes_event_idx').on(table.eventId)
  ]
)

/**
 * Journey 工作区观察快照（P3 证据持久化，local-first）。
 *
 * 一次采集 = 一行：`snapshot_type` 标记触发时机（baseline / execution_start /
 * execution_end / journey_final），`capture_status`（自身采到没有）与
 * `comparison_status`（有没有可用基线并完成比较）**分开表达**——
 * 「没有变化且比较完整」与「根本没有可比基线」绝不混成空数组或 0。
 *
 * 幂等靠 **非空 `trigger_key`**：SQLite 的 UNIQUE 对 NULL 不生效，而
 * baseline / journey_final 的 `execution_event_id` 都是 NULL，
 * `UNIQUE(journey_id, trigger_key)` 才是真正的防重键。
 *
 * 外键语义与 Journey 一致：删 Journey → 证据级联删除；删 Workspace /
 * 删 Execution Event → 只解除引用（SET NULL），历史保留。
 * **绝不存机器绝对路径**（`repository_identity` 是哈希，根目录不可得时为 NULL）。
 * 不进 change_log / iOS 同步 / Cloud / Remote。
 */
export const journeyWorkspaceSnapshots = sqliteTable(
  'journey_workspace_snapshots',
  {
    id: text('id').primaryKey(),
    journeyId: text('journey_id')
      .notNull()
      .references(() => agentJourneys.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').references(() => localWorkspaces.id, {
      onDelete: 'set null'
    }),
    executionEventId: text('execution_event_id').references((): AnySQLiteColumn => agentJourneyEvents.id, {
      onDelete: 'set null'
    }),
    /** baseline / execution_start / execution_end / journey_final */
    snapshotType: text('snapshot_type').notNull(),
    /** 幂等键：`baseline:<version>` / `start:<eventId>` / `end:<eventId>` / `final:<version>`。 */
    triggerKey: text('trigger_key').notNull(),
    /**
     * 采集自身状态：pending（已预留、尚未完成）/ ok / not_a_repository /
     * error / failed（服务层失败）。中断遗留的 pending 由下次启动的
     * `recoverInterruptedCaptures()` 标 failed + `capture_interrupted`。
     */
    captureStatus: text('capture_status').notNull(),
    /** 比较状态：not_applicable / complete / partial / baseline_unavailable / comparison_failed。 */
    comparisonStatus: text('comparison_status').notNull(),
    errorCode: text('error_code'),
    capturedAt: integer('captured_at').notNull(),
    /** sha256(realpath) 前 32 位；根目录不可得时 NULL。 */
    repositoryIdentity: text('repository_identity'),
    /** `basename#短哈希`；根目录不可得时 NULL。绝不存绝对路径。 */
    repositoryRootIdentifier: text('repository_root_identifier'),
    branch: text('branch'),
    headSha: text('head_sha'),
    treeSha: text('tree_sha'),
    indexStateHash: text('index_state_hash'),
    worktreeStateHash: text('worktree_state_hash'),
    isGit: integer('is_git').notNull().default(0),
    isWorktree: integer('is_worktree').notNull().default(0),
    isSubmodule: integer('is_submodule').notNull().default(0),
    hasUnbornHead: integer('has_unborn_head').notNull().default(0),
    trackedCount: integer('tracked_count').notNull().default(0),
    stagedCount: integer('staged_count').notNull().default(0),
    unstagedCount: integer('unstaged_count').notNull().default(0),
    untrackedCount: integer('untracked_count').notNull().default(0),
    ignoredCount: integer('ignored_count').notNull().default(0),
    /** 已确认的净变化文件数（不可判定的不混进来）。 */
    changedFilesCount: integer('changed_files_count').notNull().default(0),
    insertions: integer('insertions').notNull().default(0),
    deletions: integer('deletions').notNull().default(0)
  },
  (table) => [
    // 真正的防重键（NULL 参与的 UNIQUE 在 SQLite 里会放行重复行）
    uniqueIndex('uq_journey_ws_snapshot_trigger').on(table.journeyId, table.triggerKey),
    index('journey_ws_snapshots_journey_idx').on(table.journeyId, table.capturedAt)
  ]
)

/**
 * 快照比较得到的文件级变化摘要（P3 落元数据与统计，P4 落 Diff Artifact，
 * 补观察确定性）。
 *
 * `insertions/deletions` 可为 NULL——**不可计算时绝不写 0 冒充「没有变化」**；
 * `artifact_ref` 存版本化的 Artifact（正文/省略原因，按需经
 * `agent-journey:evidence:artifact` 读取）；`attribution` /
 * `attribution_confidence` 恒为 NULL——三类对照是读取时的纯函数计算，
 * 不落库制造第二份事实。
 *
 * `observation_status`（Migration 18）：引擎 `observation` 的持久化——
 * 与 artifact 可用性**正交**的第二轴（「正文不可展示」≠「净变化不可判断」）。
 * NULL = 历史旧数据没有该记录（绝不回填伪造）。
 */
export const journeySnapshotFiles = sqliteTable(
  'journey_snapshot_files',
  {
    id: text('id').primaryKey(),
    snapshotId: text('snapshot_id')
      .notNull()
      .references(() => journeyWorkspaceSnapshots.id, { onDelete: 'cascade' }),
    repoRelativePath: text('repo_relative_path').notNull(),
    changeKind: text('change_kind').notNull(),
    statusOrigin: text('status_origin').notNull(),
    contentHashBefore: text('content_hash_before'),
    contentHashAfter: text('content_hash_after'),
    preExistingDirty: integer('pre_existing_dirty').notNull().default(0),
    headMoved: integer('head_moved').notNull().default(0),
    renameFromPath: text('rename_from_path'),
    insertions: integer('insertions'),
    deletions: integer('deletions'),
    /** P4 展开的行范围 JSON；当前 NULL。 */
    lineRanges: text('line_ranges'),
    /** P4：版本化 Artifact（`v1:<kind>:<json>`）；正文按需读取。 */
    artifactRef: text('artifact_ref'),
    /**
     * 观察确定性：`changed` / `unavailable` / NULL（历史行）。
     * 直接存引擎 `GitFileDiff.observation`，**不从 artifact 类型反推**。
     */
    observationStatus: text('observation_status'),
    attribution: text('attribution'),
    attributionConfidence: text('attribution_confidence')
  },
  (table) => [uniqueIndex('uq_journey_snapshot_file').on(table.snapshotId, table.repoRelativePath)]
)

/**
 * P2-B2B-5.6：Lease 完成确认的持久发件箱（ACK Outbox）。
 *
 * ## 为什么需要一张表
 *
 * 业务 COMMIT 之后，Desktop 还要向 Cloud 发一次 `POST /device/leases/:id/complete`。
 * 旧实现是 `void client.complete(...)`——进程在「已 COMMIT、未发 ACK」之间
 * 退出，这次完成确认就**永久消失**：Cloud 只能等 `expires_at + 3s` 把租约
 * 物化成 expired，而业务其实已经提交。表现是「Business succeeded / Lease expired」。
 *
 * 把「要发 ACK」这件事写进**同一个业务事务**，就得到与业务数据同生共死的一条
 * 待办：COMMIT 成功则它必然存在，COMMIT 失败则它随之消失。
 *
 * ## 与四个状态域的关系（禁止混用）
 *
 * | 域 | 存在哪里 | 谁维护 |
 * |---|---|---|
 * | 业务数据 | records / record_tags … | 业务服务（同一事务） |
 * | Proposal 状态 | `mcp_write_operations.status` | 状态机（同一事务） |
 * | Execution Lease 状态 | **Cloud** 的 `mcp_execution_leases` | Cloud（ACK 驱动） |
 * | ACK 交付状态 | **本表** | 本机 Worker（重试/退避） |
 *
 * 本表的 `permanent_error` 只表示「这条 ACK 再也送不出去了」，**不**表示业务失败。
 */
export const mcpAckOutbox = sqliteTable(
  'mcp_ack_outbox',
  {
    outboxId: text('outbox_id').primaryKey(),
    /**
     * 一个 Lease 只允许一条完成确认。唯一索引让「重复入队」变成
     * `on conflict do nothing`，而不是两条并发 ACK。
     */
    leaseId: text('lease_id').notNull(),
    proposalId: text('proposal_id').notNull(),
    /** `completed` | `aborted`（与 Cloud 的 complete schema 一致）。 */
    result: text('result').notNull(),
    /** 传给 Cloud 的 operation_status（本次实现固定 `executed`）。 */
    operationStatus: text('operation_status').notNull(),
    createdAt: integer('created_at').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: integer('next_attempt_at').notNull(),
    lastAttemptAt: integer('last_attempt_at'),
    /** 最近一次失败原因（只存分类/短码，不存 token 与业务内容）。 */
    lastError: text('last_error'),
    lastHttpStatus: integer('last_http_status'),
    /**
     * 非空 = 永久失败（例如 Cloud 明确回 `NOT_FOUND` / `BINDING_MISMATCH`，
     * 或请求体不合法）。保留行以便诊断，但不再重试。**不代表业务失败**。
     */
    permanentError: text('permanent_error')
  },
  (table) => [
    uniqueIndex('uq_ack_outbox_lease').on(table.leaseId),
    index('idx_ack_outbox_due').on(table.nextAttemptAt)
  ]
)
