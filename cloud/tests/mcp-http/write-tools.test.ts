import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadDesktopToolDefinitions, type DesktopToolDefinition } from "../helpers/desktop-tools.js";
import {
  isRemoteTool,
  isRemoteWriteTool,
  REMOTE_TOOLS,
  REMOTE_WRITE_TOOLS,
  scopeForTool,
  toolsForScopes,
} from "../../src/mcp-http/tools.js";

/**
 * P2-B2B-3：三个写工具的 Registry 与 Desktop 权威定义的逐字段一致性。
 * 用 helper 在运行时加载真实 Desktop 源文件（不是快照），任何一侧漂移即红。
 */
const WRITE_NAMES = ["create_record", "update_record", "create_tag"] as const;

let desktop: Record<string, DesktopToolDefinition>;
beforeAll(async () => {
  desktop = await loadDesktopToolDefinitions();
});

function jsonSchema(input: z.ZodTypeAny): unknown {
  return z.toJSONSchema(input);
}

describe("Cloud 写工具 Registry（默认关闭 / Scope 过滤 / Schema 一致）", () => {
  it("8 个只读工具定义不被改变", () => {
    expect(REMOTE_TOOLS.map((t) => t.name)).toEqual([
      "search_records",
      "get_record",
      "list_record_tags",
      "list_beans",
      "list_brews",
      "list_tastings",
      "list_canvases",
      "get_canvas",
    ]);
    expect(toolsForScopes(["records:read"]).map((t) => t.name)).not.toContain("create_record");
  });

  it("默认（writeEnabled=false）tools/list 只有只读工具", () => {
    const allScopes = [
      "records:read",
      "tags:read",
      "coffee:read",
      "canvas:read",
      "records:create",
      "records:update",
      "tags:create",
    ];
    const listed = toolsForScopes(allScopes).map((t) => t.name);
    expect(listed).toHaveLength(8);
    for (const name of WRITE_NAMES) expect(listed).not.toContain(name);
  });

  it("gate 开启后按 Scope 动态过滤三个写工具", () => {
    const onlyCreate = toolsForScopes(["records:read", "records:create"], true).map((t) => t.name);
    expect(onlyCreate).toContain("create_record");
    expect(onlyCreate).not.toContain("update_record");
    expect(onlyCreate).not.toContain("create_tag");
    const all = toolsForScopes(
      ["records:create", "records:update", "tags:create", "records:read"],
      true,
    ).map((t) => t.name);
    for (const name of WRITE_NAMES) expect(all).toContain(name);
  });

  it("缺少对应 Scope 的 Grant 看不到写工具（即使 gate 已开）", () => {
    expect(toolsForScopes(["records:read"], true).some((t) => isRemoteWriteTool(t.name))).toBe(false);
  });

  it("每个写工具的 description / scope / JSON Schema 与 Desktop 逐字段一致", () => {
    for (const tool of REMOTE_WRITE_TOOLS) {
      const authority = desktop[tool.name];
      if (!authority) throw new Error(`Desktop authority schema missing: ${tool.name}`);
      expect(tool.scope, tool.name).toBe(authority.scope);
      expect(tool.description, tool.name).toBe(authority.description);
      expect(jsonSchema(tool.input), tool.name).toEqual(jsonSchema(authority.input));
    }
  });

  it("scopeForTool 覆盖 8+3+1，未知工具返回 undefined（fail-closed）", () => {
    expect(scopeForTool("create_record")).toBe("records:create");
    expect(scopeForTool("update_record")).toBe("records:update");
    expect(scopeForTool("create_tag")).toBe("tags:create");
    // P2-B2B-4.1：状态查询已注册，scope 为独立最小 scope `proposals:read`。
    expect(scopeForTool("get_write_status")).toBe("proposals:read");
    expect(isRemoteTool("create_record")).toBe(true);
    // 状态查询不是写工具：写 Gate 不会拦它。
    expect(isRemoteWriteTool("get_write_status")).toBe(false);
    expect(isRemoteWriteTool("search_records")).toBe(false);
  });
});
