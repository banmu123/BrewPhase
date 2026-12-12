import { describe, expect, it } from "vitest";
import { okResult, errorResult } from "../../src/mcp-http/result.js";
import { renderConsentPage } from "../../src/mcp-oauth/consent-page.js";
import type { ConsentScopeRow } from "../../src/mcp-oauth/consent-page.js";

/**
 * P2-B2B-3：Consent 文案与 MCP Result 包装的回归。
 * 这里只测纯渲染/纯包装，不需要 PostgreSQL。
 */
describe("OAuth Consent：写 Scope 单独展示且区分读写", () => {
  const base: Omit<Parameters<typeof renderConsentPage>[0], "scopes"> = {
    rid: "11111111-2222-4333-8444-555555555555",
    csrf: "csrf-token-value",
    clientName: "ChatGPT",
    clientIdentifierHost: "chatgpt.com",
    redirectHost: "chatgpt.com",
  };
  const rows = (scopes: string[]): ConsentScopeRow[] =>
    scopes.map((scope) => ({ scope: scope as ConsentScopeRow["scope"], granted: false }));

  it("只读授权页面仍显示「只读」措辞", () => {
    const html = renderConsentPage({ ...base, scopes: rows(["records:read"]), locale: "zh" });
    expect(html).toContain("仅查看权限");
    expect(html).toContain("不能创建记录");
    expect(html).toContain("Records Read");
  });

  it("含写 Scope 时不再声称只读，四个类别逐项区分（中英文）", () => {
    for (const locale of ["zh", "en"] as const) {
      const html = renderConsentPage({
        ...base,
        scopes: rows(["records:read", "records:create", "records:update", "tags:create"]),
        locale,
      });
      expect(html).not.toContain("READ-ONLY ACCESS");
      expect(html).not.toContain("仅查看权限");
      for (const code of ["records:read", "records:create", "records:update", "tags:create"]) {
        expect(html).toContain(code);
      }
      expect(html).toContain("二次确认");
      expect(html.toLowerCase()).toContain("confirmed write");
    }
  });

  it("页面不声称 AI 可直接写入，也不含外链图片", () => {
    const html = renderConsentPage({
      ...base,
      scopes: rows(["records:create"]),
      locale: "zh",
    });
    expect(html).toContain("每一笔写入都必须在 BrewPhase 桌面端由你二次确认");
    expect(html).not.toContain('src=');
  });
});

describe("MCP Result 包装回归（Cloud 原有序列化不退化）", () => {
  it("okResult 双通道 + errorResult isError 语义保持", () => {
    const ok = okResult({ status: "pending_approval", proposal_id: "op-1", executed: false });
    expect(ok.structuredContent).toMatchObject({ status: "pending_approval" });
    expect(JSON.stringify(ok)).toContain('"executed":false');
    const err = errorResult({ code: "TOOL_NOT_ALLOWED", message: "off", retryable: false });
    expect(err.isError).toBe(true);
    expect(JSON.stringify(err)).toContain("TOOL_NOT_ALLOWED");
  });

  it("outcome_unknown 状态对象经生产包装后保留四个关键字段", () => {
    const data = {
      status: "outcome_unknown",
      proposal_id: "op-old",
      may_have_committed: true,
      retryable: false,
      next_action: "verify_business_state",
    };
    const text = JSON.stringify(okResult(data));
    expect(text).toContain('"may_have_committed":true');
    expect(text).toContain('"retryable":false');
    expect(text).toContain('"next_action":"verify_business_state"');
    expect(text).not.toContain("INVALID_ARGUMENTS");
  });
});
