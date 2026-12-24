import type { Database } from 'better-sqlite3'

/**
 * 迁移是**数组 + user_version**，不是一坨 `.sql` 文件。
 *
 * 理由：打包后的应用里读不到源码目录里的 SQL 文件（asar 里路径会变），而
 * 迁移失败必须让应用停在可控状态。DDL 内联成字符串，谁在什么时候加了一版
 * 一目了然，也不依赖 drizzle-kit 的 journal 文件是否被打进包里。
 *
 * 规则：只追加，不修改已发布的版本；改表 = 新加一版。
 */
export type Migration = { version: number; name: string; sql: string }

const INIT_SQL = `
CREATE TABLE IF NOT EXISTS beans (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  roaster TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT '',
  process TEXT NOT NULL DEFAULT '',
  roast_level TEXT NOT NULL DEFAULT 'medium',
  roast_date INTEGER,
  purchase_date INTEGER,
  open_date INTEGER,
  weight_g REAL NOT NULL DEFAULT 0,
  remaining_g REAL NOT NULL DEFAULT 0,
  price REAL NOT NULL DEFAULT 0,
  channel TEXT NOT NULL DEFAULT '',
  image_path TEXT,
  flavor_tags_raw TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  stock_counted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS beans_updated_at_idx ON beans (updated_at);

CREATE TABLE IF NOT EXISTS brews (
  id TEXT PRIMARY KEY NOT NULL,
  bean_id TEXT NOT NULL REFERENCES beans(id) ON DELETE CASCADE,
  date INTEGER NOT NULL,
  method TEXT NOT NULL DEFAULT '',
  grinder TEXT NOT NULL DEFAULT '',
  grind_size TEXT NOT NULL DEFAULT '',
  water_temp REAL NOT NULL DEFAULT 0,
  coffee_g REAL NOT NULL DEFAULT 0,
  water_g REAL NOT NULL DEFAULT 0,
  time_seconds INTEGER NOT NULL DEFAULT 0,
  score INTEGER NOT NULL DEFAULT 0,
  acidity INTEGER NOT NULL DEFAULT 0,
  sweetness INTEGER NOT NULL DEFAULT 0,
  bitterness INTEGER NOT NULL DEFAULT 0,
  body INTEGER NOT NULL DEFAULT 0,
  aftertaste INTEGER NOT NULL DEFAULT 0,
  flavor_tags_raw TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  stock_deducted_g REAL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS brews_bean_idx ON brews (bean_id, date);

CREATE TABLE IF NOT EXISTS tastings (
  id TEXT PRIMARY KEY NOT NULL,
  bean_id TEXT NOT NULL REFERENCES beans(id) ON DELETE CASCADE,
  brew_id TEXT,
  date INTEGER NOT NULL,
  day_after_roast INTEGER NOT NULL DEFAULT 0,
  flavor_tags_raw TEXT NOT NULL DEFAULT '',
  score INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tastings_bean_idx ON tastings (bean_id, date);

CREATE TABLE IF NOT EXISTS phase_rules (
  id TEXT PRIMARY KEY NOT NULL,
  roast_level TEXT NOT NULL,
  rest_min_days INTEGER NOT NULL DEFAULT 2,
  rest_max_days INTEGER NOT NULL DEFAULT 5,
  peak_start_day INTEGER NOT NULL DEFAULT 5,
  peak_end_day INTEGER NOT NULL DEFAULT 21,
  decline_start_day INTEGER NOT NULL DEFAULT 21,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS phase_reminders (
  id TEXT PRIMARY KEY NOT NULL,
  bean_id TEXT NOT NULL REFERENCES beans(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  fire_date INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reminders_bean_idx ON phase_reminders (bean_id);

CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY NOT NULL,
  carrier TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  url_string TEXT NOT NULL DEFAULT '',
  canonical_url TEXT,
  provider TEXT NOT NULL DEFAULT 'generic',
  platform_content_id TEXT,
  source_name TEXT NOT NULL DEFAULT '',
  author_name TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  media_path TEXT,
  preview_path TEXT,
  thumbnail_url_string TEXT,
  metadata_status TEXT NOT NULL DEFAULT 'idle',
  repository_stars INTEGER,
  repository_forks INTEGER,
  repository_language TEXT,
  is_sample INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS records_created_idx ON records (created_at);
CREATE INDEX IF NOT EXISTS records_carrier_idx ON records (carrier);

CREATE TABLE IF NOT EXISTS record_tags (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS record_tags_name_idx ON record_tags (name);

CREATE TABLE IF NOT EXISTS record_tag_links (
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  tag_id TEXT NOT NULL REFERENCES record_tags(id) ON DELETE CASCADE,
  PRIMARY KEY (record_id, tag_id)
);

CREATE TABLE IF NOT EXISTS canvases (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS canvas_nodes (
  id TEXT PRIMARY KEY NOT NULL,
  canvas_id TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  position_x REAL NOT NULL DEFAULT 0,
  position_y REAL NOT NULL DEFAULT 0,
  width REAL NOT NULL DEFAULT 240,
  height REAL NOT NULL DEFAULT 180,
  z_index INTEGER NOT NULL DEFAULT 0,
  annotation TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS nodes_canvas_idx ON canvas_nodes (canvas_id);
CREATE INDEX IF NOT EXISTS nodes_record_idx ON canvas_nodes (record_id);
CREATE UNIQUE INDEX IF NOT EXISTS nodes_canvas_record_idx ON canvas_nodes (canvas_id, record_id);

CREATE TABLE IF NOT EXISTS canvas_strokes (
  id TEXT PRIMARY KEY NOT NULL,
  canvas_id TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
  tool_type TEXT NOT NULL DEFAULT 'pen',
  points TEXT NOT NULL DEFAULT '[]',
  color TEXT NOT NULL DEFAULT '#3b2b22',
  width REAL NOT NULL DEFAULT 2,
  opacity REAL NOT NULL DEFAULT 1,
  z_index INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS strokes_canvas_idx ON canvas_strokes (canvas_id);

CREATE TABLE IF NOT EXISTS sync_meta (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  origin_device_id TEXT NOT NULL,
  modified_at INTEGER NOT NULL,
  operation_id TEXT NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS sync_meta_rev_idx ON sync_meta (revision);

CREATE TABLE IF NOT EXISTS change_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  revision INTEGER NOT NULL,
  payload TEXT,
  device_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS change_log_entity_idx ON change_log (entity_type, entity_id);

CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  public_key TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL,
  paired_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS devices_token_idx ON devices (token_hash);

CREATE TABLE IF NOT EXISTS local_state (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
`

const SYNC_ALIGN_SQL = `
-- 002：对齐 iOS 真实模型（Phase 2），全部为追加变更，不改历史列。
ALTER TABLE beans ADD COLUMN is_sample INTEGER NOT NULL DEFAULT 0;
ALTER TABLE canvases ADD COLUMN is_sample INTEGER NOT NULL DEFAULT 0;
ALTER TABLE records ADD COLUMN content_kind TEXT NOT NULL DEFAULT '';
ALTER TABLE records ADD COLUMN link_page INTEGER NOT NULL DEFAULT 1;
ALTER TABLE records ADD COLUMN repository_issues INTEGER;
ALTER TABLE records ADD COLUMN repository_license TEXT;
ALTER TABLE devices ADD COLUMN last_sync_at INTEGER;

-- 每实体同步基线：内容指纹（SHA-256），Brew/Tasting 没有 updatedAt，靠它判变更。
CREATE TABLE IF NOT EXISTS sync_baseline (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
);

-- 两端同 UUID 不同内容：先落冲突表，绝不静默覆盖。
CREATE TABLE IF NOT EXISTS sync_conflicts (
  id TEXT PRIMARY KEY NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  local_fingerprint TEXT NOT NULL,
  remote_fingerprint TEXT NOT NULL,
  remote_payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sync_conflicts_entity_idx ON sync_conflicts (entity_type, entity_id);
`

const CONFLICT_DELETE_OP_SQL = `
-- 003：冲突记录区分「远端更新」与「远端删除」（§6.2 删除冲突保护）。
-- 旧行按默认 'upsert' 读取，语义不变。
ALTER TABLE sync_conflicts ADD COLUMN remote_operation TEXT NOT NULL DEFAULT 'upsert';
CREATE INDEX IF NOT EXISTS sync_conflicts_dedup_idx
  ON sync_conflicts (entity_type, entity_id, remote_fingerprint, remote_operation);
`

const REJECTED_REMOTE_SQL = `
-- 004：「保留电脑版本」裁决的持久化（§7）。记录被用户明确拒绝的远端指纹，
-- 相同远端内容的重复推送直接 skipped（iOS 端基线随之收敛，不再重发、不再
-- 重复产生冲突）；远端内容真实变化（新指纹）时正常重新参与合并。
CREATE TABLE IF NOT EXISTS sync_rejected (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  decided_at INTEGER NOT NULL,
  PRIMARY KEY (entity_type, entity_id, fingerprint)
);
`

const RESOLVER_METADATA_SQL = `
-- 005：Desktop 本地派生元数据独立成表（Phase 3.1）。
--
-- 为什么必须分表：records 表的 source_name / author_name / summary /
-- thumbnail_url_string / metadata_status / repository_* / canonical_url /
-- platform_content_id 都参与 iOS ↔ Desktop 的 record 指纹（两端逐字段镜像）。
-- Desktop 的 Resolver 一旦写这些列，本地指纹就会偏离 iOS 的指纹，下一次
-- 相同内容的推送被误判成「桌面端自己改过」→ 假冲突；iOS 删除时也会被
-- 误判成删除冲突。
--
-- 分表后所有权清晰：records 表 = iOS 同步数据 + 桌面用户编辑（进指纹）；
-- record_metadata = Desktop 单方抓取的展示信息（不进指纹）。
--
-- url_string 记录「这条元数据是为哪个 URL 抓的」：URL 变了整行作废，
-- 旧封面不可能挂到新链接上。record_id 是主键 + 级联删除，记录没了它也没了。
CREATE TABLE IF NOT EXISTS record_metadata (
  record_id TEXT PRIMARY KEY REFERENCES records(id) ON DELETE CASCADE,
  url_string TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'generic',
  content_id TEXT,
  canonical_url TEXT,
  title TEXT,
  description TEXT,
  thumbnail_url TEXT,
  source_name TEXT,
  author_name TEXT,
  repository_language TEXT,
  repository_stars INTEGER,
  repository_forks INTEGER,
  repository_license TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  error_message TEXT,
  fetched_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS record_metadata_url_idx ON record_metadata(url_string);
`

/** 画布便签：独立于 Records 的自由想法（title/body/颜色/位置/尺寸）。 */
const CANVAS_NOTES_SQL = `
CREATE TABLE IF NOT EXISTS canvas_notes (
  id TEXT PRIMARY KEY NOT NULL,
  canvas_id TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#f6f2df',
  position_x REAL NOT NULL DEFAULT 0,
  position_y REAL NOT NULL DEFAULT 0,
  width REAL NOT NULL DEFAULT 220,
  height REAL NOT NULL DEFAULT 180,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notes_canvas_idx ON canvas_notes (canvas_id);
`

/** MCP 接入（授权客户端 / 写审计 / 幂等）。token 只存哈希，审计不存正文。 */
const MCP_ACCESS_SQL = `
CREATE TABLE IF NOT EXISTS mcp_clients (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS mcp_clients_token_idx ON mcp_clients (token_hash);

CREATE TABLE IF NOT EXISTS mcp_operation_log (
  id TEXT PRIMARY KEY NOT NULL,
  client_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  success INTEGER NOT NULL,
  error_code TEXT,
  idempotency_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mcp_oplog_client_idx ON mcp_operation_log (client_id, created_at);

CREATE TABLE IF NOT EXISTS mcp_idempotency (
  client_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (client_id, idempotency_key)
);
`

// MARK: - Work Context（migration 008）

const WORK_CONTEXT_SQL = `
CREATE TABLE IF NOT EXISTS work_contexts (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  next_step TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS work_contexts_status_idx ON work_contexts (status);
CREATE INDEX IF NOT EXISTS work_contexts_last_activity_idx ON work_contexts (last_activity_at);

CREATE TABLE IF NOT EXISTS work_context_resources (
  id TEXT PRIMARY KEY NOT NULL,
  work_context_id TEXT NOT NULL REFERENCES work_contexts(id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'reference',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  UNIQUE (work_context_id, resource_type, resource_id)
);
CREATE INDEX IF NOT EXISTS work_context_resources_context_idx ON work_context_resources (work_context_id);
`

/**
 * 009 · Personal Direction：现状 → 方向 → 阶段。
 *
 * 三张表都是 Desktop 本地数据（不进 change_log / iOS 同步）。现状允许存在
 * 多条历史版本，靠 status 区分 draft / confirmed / archived；方向与阶段
 * 的 proposed 就是「Agent 提议、等用户确认」的那一条。
 */
const PERSONAL_DIRECTION_SQL = `
CREATE TABLE IF NOT EXISTS current_states (
  id TEXT PRIMARY KEY,
  summary TEXT NOT NULL DEFAULT '',
  work_status TEXT NOT NULL DEFAULT '',
  capabilities TEXT NOT NULL DEFAULT '',
  ongoing TEXT NOT NULL DEFAULT '',
  capacity TEXT NOT NULL DEFAULT '',
  constraints TEXT NOT NULL DEFAULT '',
  other TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  source TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS current_states_status_idx ON current_states (status, updated_at);

CREATE TABLE IF NOT EXISTS directions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  motivation TEXT NOT NULL DEFAULT '',
  time_horizon TEXT NOT NULL DEFAULT '',
  outcomes TEXT NOT NULL DEFAULT '[]',
  constraints TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'proposed',
  source TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS directions_status_idx ON directions (status, updated_at);

CREATE TABLE IF NOT EXISTS stage_goals (
  id TEXT PRIMARY KEY,
  direction_id TEXT NOT NULL REFERENCES directions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  expected_outcome TEXT NOT NULL DEFAULT '',
  completion_criteria TEXT NOT NULL DEFAULT '',
  time_horizon TEXT NOT NULL DEFAULT '',
  obstacles TEXT NOT NULL DEFAULT '',
  work_context_id TEXT REFERENCES work_contexts(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'proposed',
  source TEXT NOT NULL DEFAULT 'user',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS stage_goals_direction_idx ON stage_goals (direction_id, sort_order);
CREATE INDEX IF NOT EXISTS stage_goals_status_idx ON stage_goals (status);
`

const AI_CONVERSATIONS_SQL = `
-- Multi-AI 讨论（AI Workspace Phase 1）：一次「同时提问」一个 conversation。
-- 只存页面真实显示的回答与执行状态，不存任何登录凭据。
create table ai_conversations (
  id text primary key,
  title text not null default '',
  prompt text not null,
  providers text not null default '',
  created_at integer not null,
  updated_at integer not null
);
create index ai_conversations_created_idx on ai_conversations (created_at);

create table ai_messages (
  id text primary key,
  conversation_id text not null references ai_conversations (id) on delete cascade,
  provider text not null,
  account_id text not null default '',
  role text not null,
  content text not null default '',
  status text not null default 'completed',
  metadata text not null default '',
  created_at integer not null
);
create index ai_messages_conversation_idx on ai_messages (conversation_id, created_at);
`

const ROUNDTABLE_PANELS_SQL = `
-- 圆桌自由布局（Phase 4.2 workspace）：每个成员面板在圆桌工作区里的
-- 位置 / 尺寸 / 层级。坐标是**工作区局部坐标**（不是屏幕绝对坐标），
-- 恢复时按工作区尺寸适配。tabId 是唯一身份；圆桌关闭后布局保留，
-- 标签被关闭时由视图管理器清理对应行。
-- url 记录面板对应的网页地址：应用重启后 WebContents 必然消失，面板
-- 以「幽灵面板 + 一键重开（rebind 保留几何）」的方式诚实恢复布局，
-- 不伪造任何页面内容。
create table roundtable_panels (
  roundtable_id text not null,
  tab_id text not null,
  url text not null default '',
  x integer not null,
  y integer not null,
  width integer not null,
  height integer not null,
  z_index integer not null,
  updated_at integer not null,
  primary key (roundtable_id, tab_id)
);
`

const LOCAL_WORKSPACES_SQL = `
-- AI Card Workspace Bridge（Phase 1）：本地工作区授权登记。
-- 这是「这台机器授权过哪些文件夹」的本机事实：不进 change_log、不进 iOS 同步。
-- absolute_path 存 realpath 规范化后的路径；唯一索引做重复登记兜底，
-- 大小写不敏感的查重在 Service 层做（Windows/默认盘上只差大小写也算同一路径）。
create table local_workspaces (
  id text primary key,
  name text not null,
  absolute_path text not null,
  platform text not null default '',
  created_at integer not null,
  updated_at integer not null
);
create unique index local_workspaces_path_idx on local_workspaces (absolute_path);

-- 卡片绑定：tabId → workspaceId。**刻意不设外键**：删除工作区授权后绑定
-- 行保留成悬空引用，卡片读到 join 不上的绑定就显示「绑定失效」（规格
-- §5.6），而不是悄悄回到未绑定——这也是 roundtable_panels / mcp 日志的
-- 同款「引用可悬空」惯例。tabId 与卡片会话快照（browser.tabSession）同源：
-- 重启后 tabId 原样恢复，绑定随之命中。
create table card_workspace_bindings (
  tab_id text primary key,
  workspace_id text not null,
  created_at integer not null,
  updated_at integer not null
);
create index card_workspace_bindings_workspace_idx on card_workspace_bindings (workspace_id);
`

const REPLY_INTELLIGENCE_SQL = `
-- AI Reply Intelligence（Phase 2）：用户主动交接的 AI 回复 + 分类分段 +
-- 操作任务草稿。**只进本地库**，不进 change_log / iOS 同步。
-- 来源是「用户复制 / 粘贴 + 明确导入」——没有后台监听、没有 DOM 轮询。
create table captured_replies (
  id text primary key,
  provider_id text not null default '',
  provider_name text not null default '',
  source_url text not null default '',
  source_title text not null default '',
  tab_id text not null default '',
  workspace_id text,
  capture_method text not null default 'manual_paste',
  raw_content text not null,
  captured_at integer not null,
  created_at integer not null
);
create index captured_replies_captured_idx on captured_replies (captured_at);

-- 分类分段：categories 是 JSON 字符串数组（多标签，如
-- ["operation","shell_command"]）；start/end_offset 指向 raw_content 的
-- 原文偏移，永远能回到原始上下文。user_edited = 用户改过分类/内容，
-- 解析器永不再覆盖它。
create table reply_segments (
  id text primary key,
  reply_id text not null references captured_replies (id) on delete cascade,
  sequence integer not null,
  categories text not null default '[]',
  content text not null,
  start_offset integer not null default 0,
  end_offset integer not null default 0,
  confidence real not null default 0,
  reason text not null default '',
  user_edited integer not null default 0
);
create index reply_segments_reply_idx on reply_segments (reply_id, sequence);

-- 操作任务草稿：**只是草稿**——没有执行通道，status 恒为 draft 起步，
-- requires_approval 恒 true。payload 是 JSON（命令/代码块/文件路径候选）。
-- workspace_id 刻意无外键（与 card_workspace_bindings 同款：工作区删除后
-- 草稿保留成「待绑定」）；working_directory 只存相对路径。
create table action_drafts (
  id text primary key,
  reply_id text not null references captured_replies (id) on delete cascade,
  segment_id text references reply_segments (id) on delete set null,
  workspace_id text,
  action_type text not null default 'operation',
  title text not null,
  description text not null default '',
  payload text not null default '{}',
  working_directory text not null default '',
  risk_level text not null default 'normal',
  requires_approval integer not null default 1,
  status text not null default 'draft',
  created_at integer not null,
  updated_at integer not null
);
create index action_drafts_reply_idx on action_drafts (reply_id);
`

// MARK: - Agent Journey（migration 014）
//
// 一次 Agent 任务的执行历程。Desktop 本地数据：**不进 change_log、不进 iOS
// 同步**（与 Work Context 同一惯例），因此本版不写任何 recordChange / 同步表。
//
// 外键取舍（与 Drizzle 定义必须一致）：
// - `source_client_id` **不设外键**：撤销 MCP Client 不得删除个人历史资产；
// - `work_context_id` ON DELETE SET NULL：删项目保留 Journey；
// - `parent_event_id` ON DELETE SET NULL：链接可断、内容不丢；
// - events / edges / layouts 随 Journey 级联删除；edge 两端事件删除时级联删边。
const AGENT_JOURNEY_SQL = `
CREATE TABLE IF NOT EXISTS agent_journeys (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'created',
  source_client_id TEXT NOT NULL,
  source_agent TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  work_context_id TEXT REFERENCES work_contexts(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  capture_mode TEXT NOT NULL DEFAULT 'workflow_summary',
  schema_version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS agent_journeys_status_idx ON agent_journeys (status, updated_at);
CREATE INDEX IF NOT EXISTS agent_journeys_work_context_idx ON agent_journeys (work_context_id);
CREATE INDEX IF NOT EXISTS agent_journeys_source_client_idx ON agent_journeys (source_client_id);

CREATE TABLE IF NOT EXISTS agent_journey_events (
  id TEXT PRIMARY KEY NOT NULL,
  journey_id TEXT NOT NULL REFERENCES agent_journeys(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'agent',
  status TEXT NOT NULL DEFAULT 'completed',
  evidence_level TEXT NOT NULL DEFAULT 'agent_reported',
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  source_client_id TEXT NOT NULL,
  source_agent TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  attempt_id TEXT,
  parent_event_id TEXT REFERENCES agent_journey_events(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  metadata TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_journey_events_seq_uidx ON agent_journey_events (journey_id, sequence);
CREATE UNIQUE INDEX IF NOT EXISTS agent_journey_events_idem_uidx ON agent_journey_events (journey_id, source_client_id, idempotency_key);
CREATE INDEX IF NOT EXISTS agent_journey_events_type_idx ON agent_journey_events (journey_id, event_type);
CREATE INDEX IF NOT EXISTS agent_journey_events_attempt_idx ON agent_journey_events (journey_id, attempt_id);

CREATE TABLE IF NOT EXISTS agent_journey_edges (
  id TEXT PRIMARY KEY NOT NULL,
  journey_id TEXT NOT NULL REFERENCES agent_journeys(id) ON DELETE CASCADE,
  from_event_id TEXT NOT NULL REFERENCES agent_journey_events(id) ON DELETE CASCADE,
  to_event_id TEXT NOT NULL REFERENCES agent_journey_events(id) ON DELETE CASCADE,
  relationship_type TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_journey_edges_uidx ON agent_journey_edges (journey_id, from_event_id, to_event_id, relationship_type);
CREATE INDEX IF NOT EXISTS agent_journey_edges_from_idx ON agent_journey_edges (from_event_id);
CREATE INDEX IF NOT EXISTS agent_journey_edges_to_idx ON agent_journey_edges (to_event_id);

CREATE TABLE IF NOT EXISTS agent_journey_layouts (
  id TEXT PRIMARY KEY NOT NULL,
  journey_id TEXT NOT NULL REFERENCES agent_journeys(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES agent_journey_events(id) ON DELETE CASCADE,
  position_x REAL NOT NULL DEFAULT 0,
  position_y REAL NOT NULL DEFAULT 0,
  width REAL NOT NULL DEFAULT 240,
  height REAL NOT NULL DEFAULT 140,
  z_index INTEGER NOT NULL DEFAULT 0,
  collapsed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_journey_layouts_uidx ON agent_journey_layouts (journey_id, event_id);
`

// MARK: - Agent Journey × Canvas 融合（migration 015）
//
// 把 Journey 放进现有 Canvas，同时保持 Journey 领域独立。
//
// 为什么不能复用 `agent_journey_layouts`（迁移 14）：
//   它的唯一键是 `(journey_id, event_id)`，**没有 canvas_id**——
//   同一条 Journey 放进两块画布时无法各自保存摆位，会退化成
//   「多个 Canvas 共用一份全局绝对坐标」（§7.2 明确禁止）。
//   迁移 14 的表保持原样，定位改为「画布无关的默认摆位」（当前无写入者，
//   预留给时间线/详情页等非画布视图）；Canvas 用下面这张按画布独立的表。
//
// 一张表两种行（`event_id` 可空）：
//   - `event_id IS NULL`  → Journey Group 分组行（整组位置/尺寸/折叠）
//   - `event_id NOT NULL` → 组内事件节点行（节点摆位）
//   两个**部分唯一索引**分别约束，避免 NULL 不参与唯一性的坑。
//
// 跨记录关系与用户笔记**不放这里**：它们与画布无关（换块画布关系仍在），
// 归 Agent Journey 领域，见 `journey_record_links` / `agent_journey_notes`。
//
// 本地优先：本版**不写任何 recordChange / 同步表**——不进 change_log、
// 不进 iOS 快照、不进 Cloud。
const CANVAS_JOURNEY_SQL = `
CREATE TABLE IF NOT EXISTS canvas_journey_placements (
  id TEXT PRIMARY KEY NOT NULL,
  canvas_id TEXT NOT NULL REFERENCES canvases(id) ON DELETE CASCADE,
  journey_id TEXT NOT NULL REFERENCES agent_journeys(id) ON DELETE CASCADE,
  event_id TEXT REFERENCES agent_journey_events(id) ON DELETE CASCADE,
  position_x REAL NOT NULL DEFAULT 0,
  position_y REAL NOT NULL DEFAULT 0,
  width REAL NOT NULL DEFAULT 240,
  height REAL NOT NULL DEFAULT 140,
  z_index INTEGER NOT NULL DEFAULT 0,
  collapsed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS canvas_journey_group_uidx
  ON canvas_journey_placements (canvas_id, journey_id) WHERE event_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS canvas_journey_event_uidx
  ON canvas_journey_placements (canvas_id, event_id) WHERE event_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS canvas_journey_placements_canvas_idx
  ON canvas_journey_placements (canvas_id);
CREATE INDEX IF NOT EXISTS canvas_journey_placements_journey_idx
  ON canvas_journey_placements (journey_id);

-- 跨记录关系：Journey Event ↔ 普通 Record。归属 Agent Journey 领域
-- （不是 Canvas 展示层）：两端与画布无关，画布只是发现入口；未来 MCP 复用
-- 要在读 Journey 时一并读到，且删画布不得销毁知识关系。
-- relationship_type: references / supports / produces / validates / related_to
CREATE TABLE IF NOT EXISTS journey_record_links (
  id TEXT PRIMARY KEY NOT NULL,
  journey_id TEXT NOT NULL REFERENCES agent_journeys(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL REFERENCES agent_journey_events(id) ON DELETE CASCADE,
  record_id TEXT NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  relationship_type TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS journey_record_links_uidx
  ON journey_record_links (event_id, record_id, relationship_type);
CREATE INDEX IF NOT EXISTS journey_record_links_journey_idx
  ON journey_record_links (journey_id);
CREATE INDEX IF NOT EXISTS journey_record_links_record_idx
  ON journey_record_links (record_id);

-- 用户笔记：Journey 级（event_id 为 NULL）与 Event 级（event_id 非空）。
-- 不复用 canvas_notes：那张表 canvas_id NOT NULL 且带位置/颜色，生命周期绑画布，
-- 删画布会连带销毁用户经验。这里只存内容，与画布解耦。
CREATE TABLE IF NOT EXISTS agent_journey_notes (
  id TEXT PRIMARY KEY NOT NULL,
  journey_id TEXT NOT NULL REFERENCES agent_journeys(id) ON DELETE CASCADE,
  event_id TEXT REFERENCES agent_journey_events(id) ON DELETE CASCADE,
  body TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_journey_notes_journey_idx
  ON agent_journey_notes (journey_id);
CREATE INDEX IF NOT EXISTS agent_journey_notes_event_idx
  ON agent_journey_notes (event_id);
`

/**
 * Journey ↔ Local Workspace 绑定。
 *
 * - 只追加列，不动 Migration 1–15；旧 Journey 升级后 `workspace_id` 恒为 NULL
 *   （`ADD COLUMN` 无 DEFAULT 即 NULL，无需回填）。
 * - `ON DELETE SET NULL` 与 `work_context_id` 同一语义：删掉的是「这台机器
 *   授权过哪个文件夹」，个人历史与后续证据都不能连带销毁。
 * - SQLite 要求带 REFERENCES 的新增列默认值必须为 NULL——正好是我们要的。
 */
const JOURNEY_WORKSPACE_SQL = `
ALTER TABLE agent_journeys ADD COLUMN workspace_id TEXT REFERENCES local_workspaces(id) ON DELETE SET NULL;
CREATE INDEX agent_journeys_workspace_idx ON agent_journeys (workspace_id);
`

/**
 * Journey 工作区观察证据（P3）。只追加，不改 1–16。
 *
 * - `trigger_key` 非空 + `UNIQUE(journey_id, trigger_key)` 是真正的防重键：
 *   SQLite 的 UNIQUE 对 NULL 不生效，而 baseline/journey_final 的
 *   `execution_event_id` 都是 NULL，只靠三列联合键会放行重复快照。
 * - `capture_status`（自身采到没有）与 `comparison_status`（有没有可用基线
 *   并完成比较）分列——「无变化且比较完整」≠「没有可比基线」。
 * - 外键：删 Journey 级联删证据；删 Workspace / Execution Event 只 SET NULL。
 * - `artifact_ref` / `attribution*` 本阶段恒 NULL（P4 填），不伪造内容。
 */
const JOURNEY_EVIDENCE_SQL = `
create table journey_workspace_snapshots (
  id text primary key not null,
  journey_id text not null references agent_journeys(id) on delete cascade,
  workspace_id text references local_workspaces(id) on delete set null,
  execution_event_id text references agent_journey_events(id) on delete set null,
  snapshot_type text not null,
  trigger_key text not null,
  capture_status text not null,
  comparison_status text not null,
  error_code text,
  captured_at integer not null,
  repository_identity text,
  repository_root_identifier text,
  branch text,
  head_sha text,
  tree_sha text,
  index_state_hash text,
  worktree_state_hash text,
  is_git integer not null default 0,
  is_worktree integer not null default 0,
  is_submodule integer not null default 0,
  has_unborn_head integer not null default 0,
  tracked_count integer not null default 0,
  staged_count integer not null default 0,
  unstaged_count integer not null default 0,
  untracked_count integer not null default 0,
  ignored_count integer not null default 0,
  changed_files_count integer not null default 0,
  insertions integer not null default 0,
  deletions integer not null default 0
);
create unique index uq_journey_ws_snapshot_trigger
  on journey_workspace_snapshots (journey_id, trigger_key);
create index journey_ws_snapshots_journey_idx
  on journey_workspace_snapshots (journey_id, captured_at);

create table journey_snapshot_files (
  id text primary key not null,
  snapshot_id text not null references journey_workspace_snapshots(id) on delete cascade,
  repo_relative_path text not null,
  change_kind text not null,
  status_origin text not null,
  content_hash_before text,
  content_hash_after text,
  pre_existing_dirty integer not null default 0,
  head_moved integer not null default 0,
  rename_from_path text,
  insertions integer,
  deletions integer,
  line_ranges text,
  artifact_ref text,
  attribution text,
  attribution_confidence text
);
create unique index uq_journey_snapshot_file
  on journey_snapshot_files (snapshot_id, repo_relative_path);
`

/**
 * Migration 18：把**观察确定性**与 artifact 可用性分开存。
 *
 * `observation_status` 来自引擎 `GitFileDiff.observation` 的真实输出：
 * `changed` = 净变化已确定 / `unavailable` = 不可判定。
 * 可空、无默认值 → 历史行升级后一律 NULL（**不伪造旧数据的观察状态**），
 * 由对照层的保守兼容纯函数兜底。
 */
const JOURNEY_FILE_OBSERVATION_SQL = `
alter table journey_snapshot_files add column observation_status text;
`

/**
 * Migration 19：画布节点之间的关联边（普通 Record Node ↔ Record Node）。
 *
 * 与 `agent_journey_edges`（Journey 事件之间）是两套东西：这里连的是
 * 画布上用户/AI 摆放的记录卡。Desktop-only 本地创作（同 canvasNote 模式）：
 * 写 change_log 仅为 wipe 一致性，iOS 无对应模型不消费。
 * 同一画布同一对节点只允许一条边——应用层把两端规范化成字典序后写入。
 */
const CANVAS_EDGES_SQL = `
create table if not exists canvas_edges (
  id text primary key not null,
  canvas_id text not null references canvases(id) on delete cascade,
  from_node_id text not null references canvas_nodes(id) on delete cascade,
  to_node_id text not null references canvas_nodes(id) on delete cascade,
  relationship_type text not null default 'related',
  created_at integer not null,
  updated_at integer not null
);
create index if not exists edges_canvas_idx on canvas_edges (canvas_id);
create unique index if not exists edges_pair_idx
  on canvas_edges (canvas_id, from_node_id, to_node_id);
`

/**
 * Migration 20：独立的咖啡品饮记录。
 *
 * 与 beans / brews / tastings 没有任何外键：删豆子或冲煮不级联删除它。
 * `image_path` 复用现有媒体文件名约定（`<uuid>_thumb.jpg` 等），不存绝对路径。
 *
 * 编号说明：canvas-edges 先占用 19（test 线上库已执行过），coffee-logs 顺延
 * 为 20。两分支复用同一个版本号会让已升级的库直接跳过建表——这正是
 * 「user_version 已到位但 coffee_logs 不存在」的成因。
 */
const COFFEE_LOG_SQL = `
create table if not exists coffee_logs (
  id text primary key not null,
  name text not null,
  drink_type text not null default '',
  place_name text not null default '',
  tasted_at integer not null,
  flavor_notes text not null default '',
  notes text not null default '',
  image_path text,
  created_at integer not null,
  updated_at integer not null
);
create index if not exists coffee_logs_tasted_at_idx on coffee_logs (tasted_at);
`

/**
 * Migration 21：Remote MCP 写入提案的持久状态（L2 幂等）。
 *
 * 纯新增表，不动任何既有表。`proposal_id` 作主键——唯一性由数据库保证，
 * 不靠应用层「先查再插」。
 *
 * `status` 用 CHECK 约束枚举：写错状态名会在 SQL 层直接失败，而不是悄悄
 * 存进去、等扫描时才发现。`outcome_unknown` 不是正常流转状态，只在检测到
 * 「持久化 executing」这种实现偏离时由扫描标记。
 *
 * 索引说明：
 * - `mcp_write_ops_window_idx` 只服务「相似内容提示」的短窗口查询，**不是**
 *   幂等唯一约束——别把它当成防重放依据；
 * - `mcp_write_ops_status_idx` 服务启动扫描（按状态 + 更新时间）。
 */
const MCP_WRITE_OPERATIONS_SQL = `
create table if not exists mcp_write_operations (
  proposal_id text primary key not null,
  grant_id text not null,
  client_id text not null,
  tool_name text not null,
  params_digest text not null,
  status text not null,
  entity_type text,
  entity_id text,
  result_digest text,
  created_at integer not null,
  updated_at integer not null,
  expires_at integer,
  check (status in (
    'pending_approval',
    'approved',
    'executing',
    'succeeded',
    'failed',
    'rejected',
    'expired',
    'outcome_unknown'
  ))
);
create index if not exists mcp_write_ops_window_idx
  on mcp_write_operations (grant_id, tool_name, params_digest, created_at);
create index if not exists mcp_write_ops_status_idx
  on mcp_write_operations (status, updated_at);
`

/**
 * Migration 22（P2-B2B-2）：`mcp_write_operations.last_error_code`。
 *
 * - 只加一列，不动任何既有行/列（旧行该列为 NULL）；
 * - CHECK 限定为 `RemoteWriteRefusalCode` 全集（`remote-write.ts:64-78`）：
 *   错误码本身受 TS 联合类型约束，CHECK 是防垃圾数据进库的最后一道；
 *   未来新增码时走下一个 migration，而不是放宽这份约束；
 * - `failure_class` 不建列：当前代码路径里 `failed` 全部来自「事务回滚
 *   （有证据未提交）」或「确认后执行前拒绝」，类别可由
 *   `last_error_code → 固定分类表`（`remote-write-service.ts` 的
 *   `failureClassFor`）可靠判定，无需冗余列。
 */
const MCP_WRITE_OPERATIONS_ERROR_CODE_SQL = `
alter table mcp_write_operations add column last_error_code text
  check (last_error_code is null or last_error_code in (
    'NOT_FOUND',
    'NOT_PENDING',
    'EXPIRED',
    'REJECTED',
    'GRANT_REVOKED',
    'PAYLOAD_UNAVAILABLE',
    'ALREADY_EXECUTING',
    'OUTCOME_UNKNOWN',
    'PROPOSAL_CONFLICT',
    'VALIDATION_ERROR',
    'STALE_RECORD',
    'MISSING_REFERENCE',
    'EXECUTION_FAILED'
  ));
`

/**
 * Migration 23（P2-B2B-3.2）：`mcp_write_operations.invalidation_reason`。
 *
 * 为什么是「加一列」而不是复用 `last_error_code`：
 * - 一次失效**不是一次执行**。把 `remote_write_disabled` 塞进 `last_error_code`
 *   会让 `failureClassFor` 把它当成执行失败类别，进而影响「能否重新提案」的
 *   判断——那正好把语义搞反了；
 * - 只加列不改表：SQLite 的 `ALTER TABLE ADD COLUMN` 不能带 NOT NULL 无默认值，
 *   但对 CHECK 是允许的（既有行为 NULL，天然通过）；
 * - 历史 Migration 21 / 22 一个字不动。
 */
const MCP_WRITE_OPERATIONS_INVALIDATION_SQL = `
alter table mcp_write_operations add column invalidation_reason text
  check (invalidation_reason is null or invalidation_reason in (
    'remote_write_disabled',
    'grant_revoked',
    'device_revoked',
    'account_changed',
    'expired'
  ));
`

const MCP_WRITE_OPERATIONS_RESULT_KIND_SQL = `
alter table mcp_write_operations add column result_kind text
  check (result_kind is null or result_kind in (
    'created',
    'existing_reused'
  ));
`

/**
 * Migration 25（P2-B2B-5.6）：ACK Outbox。
 *
 * - `lease_id` 唯一：同一个 Lease 只允许一条完成确认，重复入队是 no-op；
 * - `next_attempt_at` 单列索引：Worker 只按「到期的」扫描，不扫全表；
 * - 不存任何凭据：设备 token 每次从内存取，绝不落库；
 * - 不存业务参数：这一行只说「哪个 Lease 的完成确认还没送到」，
 *   没有任何可以重放业务写入的信息。
 */
const ACK_OUTBOX_SQL = `
create table if not exists mcp_ack_outbox (
  outbox_id text primary key not null,
  lease_id text not null,
  proposal_id text not null,
  result text not null,
  operation_status text not null,
  created_at integer not null,
  attempts integer not null default 0,
  next_attempt_at integer not null,
  last_attempt_at integer,
  last_error text,
  last_http_status integer,
  permanent_error text,
  check (result in ('completed', 'aborted'))
);
create unique index if not exists uq_ack_outbox_lease
  on mcp_ack_outbox (lease_id);
create index if not exists idx_ack_outbox_due
  on mcp_ack_outbox (next_attempt_at);
`

/**
 * Migration 26：全局 Record ↔ Record 知识关系（Knowledge Network P0）。
 *
 * 与 Canvas 完全解耦：两端直接指向 records，不经过 canvas_nodes / canvas_edges；
 * 删画布或删节点不影响本表。旧 `canvas_edges` 保持原样，**不自动转换**成
 * 全局关系——画布上的连线是展示层创作，不等于用户确认过的知识关系。
 *
 * 删除策略：records 是物理删除（`deleteRecord` 与同步删除都直接 DELETE），
 * 故两端 FK 用 ON DELETE CASCADE，记录没了关系随之消失；不引入软删除。
 *
 * 对称关系（contradicts / related_to）在仓储写入边界按字典序规范化两端，
 * 因此下面的唯一索引对「A→B 与 B→A」只留一条；有向关系保留原始方向，
 * A produces B 与 B produces A 是两条不同的边。
 *
 * 本地知识资产：不写 change_log / sync_meta，不进 iOS 或 Cloud 同步。
 */
const RECORD_RELATIONS_SQL = `
create table if not exists record_relations (
  id text primary key not null,
  source_record_id text not null references records(id) on delete cascade,
  target_record_id text not null references records(id) on delete cascade,
  relationship_type text not null,
  status text not null default 'proposed',
  source text not null,
  reason text not null,
  evidence_json text,
  created_by_client_id text,
  created_at integer not null,
  updated_at integer not null,
  reviewed_at integer,
  constraint record_relations_no_self check (source_record_id <> target_record_id),
  constraint record_relations_type check (
    relationship_type in ('references','supports','produces','validates','contradicts','related_to')
  ),
  constraint record_relations_status check (status in ('proposed','confirmed','rejected')),
  constraint record_relations_source check (source in ('agent','user')),
  constraint record_relations_reason check (
    length(trim(reason, char(9) || char(10) || char(13) || ' ')) > 0
  ),
  constraint record_relations_evidence check (evidence_json is null or json_valid(evidence_json))
);
create index if not exists record_relations_source_idx on record_relations (source_record_id);
create index if not exists record_relations_target_idx on record_relations (target_record_id);
create index if not exists record_relations_status_idx on record_relations (status);
create unique index if not exists record_relations_pair_type_uidx
  on record_relations (source_record_id, target_record_id, relationship_type);
`

/**
 * 手动布局标记（Phase 3 Batch 1 / C3）：`is_position_manual`。
 *
 * - `canvas_nodes` 与 `canvas_journey_placements` 各加一列，历史行默认 0
 *   （视为可被自动布局管理；用户显式拖动才写 1）；
 * - 纯 DDL、无数据迁移；与同步指纹/协议无关（iOS 快照不包含该列）。
 */
const CANVAS_MANUAL_PINS_SQL = `
alter table canvas_nodes add column is_position_manual integer not null default 0;
alter table canvas_journey_placements add column is_position_manual integer not null default 0;
`

export const migrations: Migration[] = [
  { version: 1, name: 'init', sql: INIT_SQL },
  { version: 2, name: 'sync-align-ios', sql: SYNC_ALIGN_SQL },
  { version: 3, name: 'conflict-delete-operation', sql: CONFLICT_DELETE_OP_SQL },
  { version: 4, name: 'rejected-remote-fingerprints', sql: REJECTED_REMOTE_SQL },
  { version: 5, name: 'resolver-metadata-separation', sql: RESOLVER_METADATA_SQL },
  { version: 6, name: 'canvas-notes', sql: CANVAS_NOTES_SQL },
  { version: 7, name: 'mcp-access', sql: MCP_ACCESS_SQL },
  { version: 8, name: 'work-contexts', sql: WORK_CONTEXT_SQL },
  { version: 9, name: 'personal-direction', sql: PERSONAL_DIRECTION_SQL },
  { version: 10, name: 'ai-conversations', sql: AI_CONVERSATIONS_SQL },
  { version: 11, name: 'roundtable-panels', sql: ROUNDTABLE_PANELS_SQL },
  { version: 12, name: 'local-workspaces', sql: LOCAL_WORKSPACES_SQL },
  { version: 13, name: 'reply-intelligence', sql: REPLY_INTELLIGENCE_SQL },
  { version: 14, name: 'agent-journeys', sql: AGENT_JOURNEY_SQL },
  { version: 15, name: 'canvas-journey-fusion', sql: CANVAS_JOURNEY_SQL },
  { version: 16, name: 'journey-workspace-binding', sql: JOURNEY_WORKSPACE_SQL },
  { version: 17, name: 'journey-workspace-evidence', sql: JOURNEY_EVIDENCE_SQL },
  { version: 18, name: 'journey-file-observation', sql: JOURNEY_FILE_OBSERVATION_SQL },
  { version: 19, name: 'canvas-edges', sql: CANVAS_EDGES_SQL },
  { version: 20, name: 'coffee-logs', sql: COFFEE_LOG_SQL },
  { version: 21, name: 'mcp-write-operations', sql: MCP_WRITE_OPERATIONS_SQL },
  { version: 22, name: 'mcp-write-operations-error-code', sql: MCP_WRITE_OPERATIONS_ERROR_CODE_SQL },
  {
    version: 23,
    name: 'mcp-write-operations-invalidation',
    sql: MCP_WRITE_OPERATIONS_INVALIDATION_SQL
  },
  {
    version: 24,
    name: 'mcp-write-operations-result-kind',
    sql: MCP_WRITE_OPERATIONS_RESULT_KIND_SQL
  },
  {
    version: 25,
    name: 'mcp-ack-outbox',
    sql: ACK_OUTBOX_SQL
  },
  { version: 26, name: 'record-relations', sql: RECORD_RELATIONS_SQL },
  { version: 27, name: 'canvas-manual-pins', sql: CANVAS_MANUAL_PINS_SQL }
]

export const LATEST_MIGRATION_VERSION = migrations[migrations.length - 1]?.version ?? 0

/**
 * 迁移注册表不变量：从 1 开始连续递增且版本唯一。
 *
 * 旧测试与 E2E 种子按 `user_version = migrations.length` 建库，隐含
 * 「数组长度 === 最大版本号」；任何跳号或复用都会破坏升级路径。
 */
export function assertValidMigrationRegistry(list: readonly Migration[]): void {
  if (list.length === 0) throw new Error('migration registry is empty')
  list.forEach((migration, index) => {
    const expected = index + 1
    if (migration.version !== expected) {
      throw new Error(
        `invalid migration registry at index ${index}: expected version ${expected}, got ${migration.version}`
      )
    }
  })
}

/**
 * 逐版执行，每版一个事务。失败时**不吞异常**：调用方（`openDatabase`）会把
 * 应用停在「数据库不可用」状态，而不是继续用一个半迁移的库。
 */
export function migrate(sqlite: Database, list: readonly Migration[] = migrations): void {
  assertValidMigrationRegistry(list)
  const current = Number(sqlite.pragma('user_version', { simple: true }) ?? 0)
  for (const migration of list) {
    if (migration.version <= current) continue
    sqlite.exec('BEGIN')
    try {
      sqlite.exec(migration.sql)
      sqlite.pragma(`user_version = ${migration.version}`)
      sqlite.exec('COMMIT')
    } catch (error) {
      sqlite.exec('ROLLBACK')
      throw new Error(
        `migration ${migration.version} (${migration.name}) failed: ${(error as Error).message}`
      )
    }
  }
}


