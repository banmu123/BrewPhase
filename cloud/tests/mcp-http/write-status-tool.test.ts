import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  REMOTE_STATUS_TOOL_NAMES,
  REMOTE_STATUS_TOOLS,
  REMOTE_TOOLS,
  REMOTE_WRITE_TOOL_NAMES,
  toolsForScopes,
} from "../../src/mcp-http/tools.js";
import { renderConsentPage } from "../../src/mcp-oauth/consent-page.js";
import type { McpScope } from "../../src/mcp-oauth/constants.js";

/**
 * P2-B2B-4.1：`get_write_status` 的注册表 / scope / 文案契约。
 *
 * 这一组**不碰数据库**：它验证的是「工具面」本身——名字、scope、可见性、
 * 以及与 Desktop 权威 schema 的逐字段一致。真实身份与 SQLite 的行为在
 * Desktop 的集成测试与本轮 E2E 里验证。
 */

const READ_SCOPES: McpScope[] = ["records:read", "tags:read", "coffee:read", "canvas:read"];

describe("get_write_status：注册表", () => {
  it("恰有一个状态查询工具，名字与 scope 固定", () => {
    expect(REMOTE_STATUS_TOOLS).toHaveLength(1);
    expect(REMOTE_STATUS_TOOLS[0]?.name).toBe("get_write_status");
    expect(REMOTE_STATUS_TOOLS[0]?.scope).toBe("proposals:read");
    expect(REMOTE_STATUS_TOOL_NAMES).toEqual(["get_write_status"]);
  });

  it("不属于写工具集合（写 Gate 不会拦截状态查询）", () => {
    expect(REMOTE_WRITE_TOOL_NAMES).not.toContain("get_write_status");
    // 只读 8 件套也不被污染——历史断言（length=8）仍然成立。
    expect(REMOTE_TOOLS).toHaveLength(8);
    expect(REMOTE_TOOLS.map((tool) => tool.name)).not.toContain("get_write_status");
  });

  it("入参只有 proposal_id，且是必填 uuid；未知键被剥离", () => {
    const schema = REMOTE_STATUS_TOOLS[0]?.input;
    expect(schema).toBeDefined();
    const ok = schema!.safeParse({ proposal_id: "11111111-1111-4111-8111-111111111111" });
    expect(ok.success).toBe(true);

    expect(schema!.safeParse({}).success).toBe(false);
    expect(schema!.safeParse({ proposal_id: "not-a-uuid" }).success).toBe(false);
    // 伪造身份字段：与三个写工具同一规则——MCP 边界剥离，绝不进入 handler。
    // 归属只由认证上下文决定，所以「剥离」与「拒绝」在安全上等价。
    for (const forged of [{ grant_id: "g" }, { user_id: "u" }, { device_id: "d" }, { retry: true }]) {
      const result = schema!.safeParse({
        proposal_id: "11111111-1111-4111-8111-111111111111",
        ...forged,
      });
      expect(result.success, JSON.stringify(forged)).toBe(true);
      expect(Object.keys(result.data as object)).toEqual(["proposal_id"]);
    }
  });

  it("与 Desktop 权威 schema 的 JSON 结构逐字段一致", async () => {
    const matched = import.meta.glob("../../../Desktop/src/shared/contracts/remote-write.ts");
    const loader = Object.values(matched)[0];
    if (!loader) throw new Error("Desktop remote-write contract not found");
    const desktop = (await loader()) as { remoteWriteStatusInputSchema: z.ZodTypeAny };
    const cloudJson = z.toJSONSchema(REMOTE_STATUS_TOOLS[0]!.input as z.ZodTypeAny);
    const desktopJson = z.toJSONSchema(desktop.remoteWriteStatusInputSchema);
    expect(cloudJson).toEqual(desktopJson);
  });
});

describe("tools/list 过滤：状态查询与写 Gate 解耦", () => {
  it("只有 4 个读 scope → 8 个工具，不含状态查询", () => {
    const listed = toolsForScopes(READ_SCOPES);
    expect(listed).toHaveLength(8);
    expect(listed.map((tool) => tool.name)).not.toContain("get_write_status");
  });

  it("加 proposals:read → 9 个，含状态查询（写 Gate 关闭时也可见）", () => {
    const listed = toolsForScopes([...READ_SCOPES, "proposals:read"], false);
    expect(listed).toHaveLength(9);
    expect(listed.map((tool) => tool.name)).toContain("get_write_status");
    // 写工具仍然不可见。
    expect(listed.map((tool) => tool.name)).not.toContain("create_record");
  });

  it("写 Gate 打开也不改变状态查询的可见性", () => {
    const off = toolsForScopes([...READ_SCOPES, "proposals:read"], false);
    const on = toolsForScopes([...READ_SCOPES, "proposals:read", "records:create"], true);
    expect(on.map((tool) => tool.name)).toContain("get_write_status");
    expect(on.length).toBe(off.length + 1); // 只多出 create_record
  });

  it("只有 proposals:read（无任何读 scope）→ 只列状态查询", () => {
    const listed = toolsForScopes(["proposals:read"]);
    expect(listed.map((tool) => tool.name)).toEqual(["get_write_status"]);
  });
});

describe("Consent 文案", () => {
  const base = {
    rid: "11111111-2222-4333-8444-555555555555",
    clientName: "Status Client",
    csrf: "csrf-token-value",
    clientIdentifierHost: "status.example",
    redirectHost: "status.example",
    locale: "zh" as const,
  };

  it("proposals:read 单独成条，说明只能看自己发起的请求且不含正文", () => {
    const html = renderConsentPage({
      ...base,
      scopes: [
        { scope: "records:create" as McpScope, granted: false },
        { scope: "proposals:read" as McpScope, granted: false },
      ],
    });
    expect(html).toContain("Proposals Read — 查看写入请求状态");
    expect(html).toContain("查看本应用自己发起的写入请求处于什么状态");
    expect(html).toContain("只能看到本应用创建的那些请求，且不含记录正文");
  });

  it("只授 proposals:read 时不会出现「只会读取记录内容」的误导描述", () => {
    const html = renderConsentPage({ ...base, scopes: [{ scope: "proposals:read" as McpScope, granted: false }] });
    expect(html).toContain("Proposals Read");
    expect(html).not.toContain("Records Create — 新建记录");
  });
});
