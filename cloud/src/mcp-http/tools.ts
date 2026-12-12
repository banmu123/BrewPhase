import { z } from "zod";
import type { McpScope } from "../mcp-oauth/constants.js";

/**
 * Remote MCP 的**只读工具面**。
 *
 * ## 唯一事实来源与一致性
 *
 * 本文件的 name / description / input schema 必须与 Desktop 的
 * `Desktop/src/shared/mcp/tool-schemas.ts`（`TOOL_DEFINITIONS`）**深度一致**。
 * 这不是「抄一遍就算」——`tests/mcp-http/schema.test.ts` 会直接 import
 * Desktop 的权威定义，对两侧做逐字段比较（描述逐字符、`z.toJSONSchema`
 * 结构深比较、scope 映射逐项、数量恰为 8）。任何一侧漂移都会让测试转红。
 *
 * 为什么 Cloud 不能直接 import Desktop 的模块：Cloud 是独立 pnpm 项目、
 * 独立构建（`tsc -p tsconfig.build.json` 只编译 `cloud/src`），跨项目 import
 * 会让生产构建依赖 Desktop 源码。因此这里维护**受测试约束的副本**。
 *
 * ## 只读纪律
 *
 * 本阶段只开放 8 个只读工具：`create_record` / `update_record` /
 * `create_canvas` 等写工具**不得**出现在这里——写工具需要发送者约束
 * （DPoP / per-request nonce，安全 §3.2.1 OQ-16）才能开放。
 */

const uuid = z.string().uuid();

const recordPage = {
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).optional(),
};

const coffeePage = {
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).optional(),
};

/** 一个 Remote MCP 只读工具的完整定义。 */
export interface RemoteToolDefinition {
  readonly name: string;
  /** 执行该工具所需的最小 scope（§5.8 表）。 */
  readonly scope: McpScope;
  readonly description: string;
  readonly input: z.ZodObject<z.ZodRawShape>;
}

/**
 * 8 个只读工具，顺序即 `tools/list` 的返回顺序。
 *
 * scope 映射（设计 §5.8，与 Desktop `TOOL_DEFINITIONS[...].scope` 一致）：
 * `records:read` → search_records / get_record；`tags:read` → list_record_tags；
 * `coffee:read` → list_beans / list_brews / list_tastings；
 * `canvas:read` → list_canvases / get_canvas。
 */
export const REMOTE_TOOLS: readonly RemoteToolDefinition[] = [
  {
    name: "search_records",
    scope: "records:read",
    description:
      "Search the user's BrewPhase records (articles, links, images, videos, text notes). " +
      "Matches title, body, note, source/author/summary, URL, and desktop-fetched metadata. " +
      "Returns summaries; use get_record for full content.",
    input: z.object({
      search: z.string().max(200).optional().describe("Free-text query matched against record fields"),
      carrier: z.enum(["link", "image", "video", "text"]).optional().describe("Filter by record carrier type"),
      tag_id: uuid.optional().describe("Only records carrying this tag id"),
      ...recordPage,
    }),
  },
  {
    name: "get_record",
    scope: "records:read",
    description:
      "Read one record in full: title, body, note, URL, provider, tags, metadata, timestamps.",
    input: z.object({ record_id: uuid }),
  },
  {
    name: "list_record_tags",
    scope: "tags:read",
    description:
      "List all record tags with their ids, so records can be filtered or tagged by id.",
    input: z.object({}),
  },
  {
    name: "list_beans",
    scope: "coffee:read",
    description:
      "List coffee beans with stock, roast level and roast date. days_since_roast is derived from roast_date; " +
      "null when the roast date is unknown (never invented).",
    input: z.object({
      status: z.enum(["active", "finished"]).optional(),
      ...coffeePage,
    }),
  },
  {
    name: "list_brews",
    scope: "coffee:read",
    description: "List brews (recipe parameters, scores, flavor tags). Read-only in V1.",
    input: z.object({
      bean_id: uuid.optional(),
      since_ms: z.number().int().optional().describe("Only brews at or after this epoch-millisecond timestamp"),
      ...coffeePage,
    }),
  },
  {
    name: "list_tastings",
    scope: "coffee:read",
    description: "List tastings. Read-only in V1.",
    input: z.object({
      bean_id: uuid.optional(),
      since_ms: z.number().int().optional(),
      ...coffeePage,
    }),
  },
  {
    name: "list_canvases",
    scope: "canvas:read",
    description: "List canvases with node and note counts.",
    input: z.object({}),
  },
  {
    name: "get_canvas",
    scope: "canvas:read",
    description:
      "Read one canvas: record nodes (with record title, summary, carrier, source and url, plus positions), " +
      "notes, relationship edges, and stroke metadata (no point data, no file paths). This is the input for " +
      "understanding the board before you rearrange it — read the record content, not just the ids.",
    input: z.object({ canvas_id: uuid }),
  },
] as const;

/**
 * 三个受控写工具（P2-B2B-3）。参数 shape 与 Desktop
 * `src/shared/mcp/tool-schemas.ts` 的权威定义逐字段一致，并由
 * `tests/mcp-http/write-tools.test.ts` 用 `z.toJSONSchema` 深比较钉死——
 * 不允许出现两套不一致的 JSON Schema。
 *
 * **默认不可用**：只有 `toolsForScopes(scopes, writeGateEnabled=true)` 才会
 * 把它们列入 tools/list；handler 的 tools/call 回调与 dispatch 准入各自
 * 独立复查 gate（见 handler.ts / dispatch-guard.ts）。
 */
export const REMOTE_WRITE_TOOLS: readonly RemoteToolDefinition[] = [
  {
    name: 'create_record',
    scope: 'records:create',
    description:
      'Create a text or link record. For links the platform (YouTube/Bilibili/X/GitHub/generic) ' +
      'is detected by BrewPhase — do not provide provider or canonical fields. Media upload is ' +
      'not supported in V1. Requires a two-step approval: the user approves in BrewPhase ' +
      'Desktop, then Cloud issues a short-lived execution lease. A lease that expires, a ' +
      'request timeout, or a lost completion ACK does NOT mean the write failed: a previously ' +
      'authorized operation may still commit after the device resumes. Do not retry by creating ' +
      'the same record again — call get_write_status first.',
    input: z.object({
      carrier: z.enum(['link', 'text']),
      title: z.string().max(500).optional(),
      note: z.string().max(20_000).optional().describe('Free-form body / personal note'),
      url: z.string().max(2_000).optional().describe('Required for carrier=link, must be a valid http(s) URL'),
      tag_ids: z.array(uuid).max(20).optional(),
      idempotency_key: z
        .string()
        .min(1)
        .max(200)
        .describe('Stable key so a retried create does not duplicate the record')
    })
  },
  {
    name: 'update_record',
    scope: 'records:update',
    description:
      'Update title/note/url/tags of an existing record. expected_updated_at is optional and ' +
      'deprecated: the desktop reads the current version itself, so a concurrent edit is ' +
      'rejected with STALE_RECORD instead of being overwritten. Cannot change carrier or media. ' +
      'Requires a two-step approval and a short-lived execution lease. A lease that expires, a ' +
      'request timeout, or a lost completion ACK does NOT mean the update failed: a previously ' +
      'authorized operation may still commit after the device resumes. Do not retry blindly — ' +
      'call get_write_status first.',
    input: z.object({
      record_id: uuid,
      // P2-B2B-4.3：可选、已废弃。版本快照由 Desktop 读取，调用方传值会被覆盖。
      expected_updated_at: z.number().int().optional(),
      patch: z
        .object({
          title: z.string().max(500).optional().describe('Empty string clears the title'),
          note: z.string().max(20_000).optional().describe('Empty string clears the note'),
          url: z.string().max(2_000).optional().describe('New URL; old fetched metadata is invalidated'),
          tag_ids: z.array(uuid).max(20).optional().describe('Replaces the full tag set')
        })
        .refine((value) => Object.keys(value).length > 0, { message: 'patch must contain at least one field' })
    })
  },
  {
    name: 'create_tag',
    scope: 'tags:create',
    description:
      'Create a tag (1-40 chars). If a tag with the same name already exists it is reused ' +
      'instead of duplicated; the write status reports result_kind "created" or ' +
      '"existing_reused". Requires a two-step approval and a short-lived execution lease. A ' +
      'lease that expires, a request timeout, or a lost completion ACK does NOT mean the tag ' +
      'was not created: a previously authorized operation may still commit after the device ' +
      'resumes. Do not retry blindly — call get_write_status first.',
    input: z.object({ name: z.string().trim().min(1).max(40) })
  }
] as const;

/** 写工具名集合（与只读面分离，便于 gate 与 dispatch 各自判定）。 */
export const REMOTE_WRITE_TOOL_NAMES = REMOTE_WRITE_TOOLS.map((tool) => tool.name);

/**
 * 状态查询工具（P2-B2B-4.1）。
 *
 * 三个「不」：
 * - **不**随写 Gate 开关：Kill Switch 关闭新写之后，用户仍需要能查此前
 *   已创建提案的结果；把查询一起关掉等于让在途请求失联。
 * - **不**进 `REMOTE_WRITE_TOOLS`：那一组的语义是「会创建提案」，会被
 *   `writeDispatchRefusal` 拦在 gate 之后；查询不走那条路。
 * - **不**接受身份参数：grantId 只来自已认证上下文，见 Desktop 侧实现。
 */
export const REMOTE_STATUS_TOOLS = [
  {
    name: "get_write_status",
    scope: "proposals:read",
    description:
      "Read the current status of a write proposal you created earlier (pending_approval / " +
      "succeeded / rejected / expired / failed / outcome_unknown). status is the effective " +
      "state: once expires_at has passed, the proposal reports expired even if the desktop has " +
      "not rewritten its row yet. This is the proposal state, not the lease state: an expired " +
      "lease, a timed-out request or a lost completion ACK does not mean the write failed, and " +
      "an executed write may exist while Cloud still lists its lease as open. outcome_unknown " +
      "means the device could not confirm the result (ok:true, may_have_committed:true, " +
      "retryable:false, next_action:verify_business_state) — verify the business record before " +
      "deciding, and never re-issue the same write merely because a lease expired. On " +
      "succeeded, create_tag also reports result_kind = created | existing_reused. Read-only: " +
      "it never creates, approves or retries a write.",
    input: z.object({ proposal_id: uuid }),
  },
] as const;

/** 状态查询工具名集合。 */
export const REMOTE_STATUS_TOOL_NAMES = REMOTE_STATUS_TOOLS.map((tool) => tool.name);

const BY_NAME = new Map(
  [...REMOTE_TOOLS, ...REMOTE_WRITE_TOOLS, ...REMOTE_STATUS_TOOLS].map((tool) => [tool.name, tool]),
);

/** 工具名 → 所需 scope；未知工具名返回 `undefined`（调用方 fail-closed）。 */
export function scopeForTool(tool: string): McpScope | undefined {
  return BY_NAME.get(tool)?.scope;
}

export function isRemoteTool(tool: string): boolean {
  return BY_NAME.has(tool);
}

export function isRemoteWriteTool(tool: string): boolean {
  return (REMOTE_WRITE_TOOL_NAMES as readonly string[]).includes(tool);
}

/**
 * 工具面过滤：
 * - 8 个只读**恒定**可见（按 scope）；
 * - `get_write_status` 只要有 `proposals:read` 就可见，**与写 Gate 无关**；
 * - 三个写工具仅在 `writeEnabled=true` 且 grant 含对应 scope 时列出。
 */
export function toolsForScopes(scopes: readonly string[], writeEnabled = false): RemoteToolDefinition[] {
  const granted = new Set(scopes);
  const readOnly = REMOTE_TOOLS.filter((tool) => granted.has(tool.scope));
  const status = REMOTE_STATUS_TOOLS.filter((tool) => granted.has(tool.scope));
  if (!writeEnabled) return [...readOnly, ...status];
  return [
    ...readOnly,
    ...status,
    ...REMOTE_WRITE_TOOLS.filter((tool) => granted.has(tool.scope)),
  ];
}
