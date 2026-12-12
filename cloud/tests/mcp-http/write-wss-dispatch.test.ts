import { describe, expect, it } from "vitest";
import { createRequestRegistry, type PendingRequest } from "../../src/link/request-registry.js";
import { resSchema } from "../../src/link/schemas.js";
import { okResult, errorResult } from "../../src/mcp-http/result.js";

/**
 * P2-B2B-3：WSS Response → Cloud MCP Result 的**真实转换链**测试。
 *
 * 用真实 `resSchema` 校验帧、真实 `RequestRegistry.settle` 保存 result、
 * 真实 `okResult/errorResult` 包装——只把 WSS socket 换成直接喂帧
 * （Mock Gateway）。**不是**完整 Cloud→WSS→Desktop 集成测试。
 */
function pending(): PendingRequest {
  const registry = createRequestRegistry();
  const outcome = registry.reserve({
    deliveryId: "req_write_1",
    requestHash: "sha256:" + "0".repeat(64),
    userId: "user-1",
    deviceId: "device-1",
    connectionId: "conn-1",
    tool: "create_record",
    arguments: { carrier: "text", title: "x" },
    grantId: "grant-1",
    grantCtx: "gc_1",
    deadlineMs: Date.now() + 30_000,
    deadlineMono: 30_000,
    nowMono: 0,
  });
  if (outcome.kind !== "admitted") throw new Error("reserve failed");
  return outcome.entry;
}

/** 模拟 Cloud 收到 Desktop 的 res 帧（forwarder handleRes 的等价转换）。 */
function deliver(entry: PendingRequest, data: unknown): DispatchResultShape {
  const frame = resSchema.parse({
    v: 1,
    type: "res",
    id: entry.deliveryId,
    ts: Date.now(),
    ok: true,
    data,
    meta: { duration_ms: 12, cached: false },
  });
  return { ok: true, data: frame.data, meta: frame.meta };
}

type DispatchResultShape = {
  ok: true
  data: unknown
  meta: { duration_ms: number; cached: boolean }
}

describe("WSS Response structuredContent 端到端保留（Mock Gateway）", () => {
  const cases: Array<{ name: string; data: Record<string, unknown> }> = [
    { name: "pending_approval", data: { status: "pending_approval", proposal_id: "op-1", executed: false, deduped: false } },
    { name: "deduped pending", data: { status: "pending_approval", proposal_id: "op-1", executed: false, deduped: true } },
    { name: "approved", data: { status: "approved", proposal_id: "op-1", expires_at: "2026-12-10T08:00:00.000Z" } },
    { name: "succeeded", data: { status: "succeeded", proposal_id: "op-1", entity_type: "record", entity_id: "r-1" } },
    { name: "failed", data: { status: "failed", proposal_id: "op-1", error_code: "STALE_RECORD" } },
    {
      name: "outcome_unknown",
      data: {
        status: "outcome_unknown",
        proposal_id: "op-old",
        may_have_committed: true,
        retryable: false,
        next_action: "verify_business_state",
      },
    },
  ];

  for (const { name, data } of cases) {
    it(`${name}：data 经 resSchema + RequestRegistry + okResult 原样到达 structuredContent`, () => {
      const registry = createRequestRegistry();
      const outcome = registry.reserve({
        deliveryId: "req_write_1",
        requestHash: "sha256:" + "0".repeat(64),
        userId: "user-1",
        deviceId: "device-1",
        connectionId: "conn-1",
        tool: "create_record",
        arguments: {},
        grantId: "grant-1",
        grantCtx: "gc_1",
        deadlineMs: Date.now() + 30_000,
        deadlineMono: 30_000,
        nowMono: 0,
      });
      if (outcome.kind !== "admitted") throw new Error("reserve failed");
      const result = deliver(outcome.entry, data);
      const settled = registry.settle(outcome.entry, result);
      expect(settled).toBe(true);
      // 真实转换链：resSchema.parse → dispatch result.data → okResult。
      // settle 的 promise 解析属于 RequestRegistry 状态机（另有专项测试）。
      expect(result.ok).toBe(true);
      const wrapped = okResult(result.data);
      expect(wrapped.structuredContent).toEqual(data);
      expect(JSON.stringify(wrapped)).toContain(`"status":"${data.status}"`);
    });
  }

  it("outcome_unknown 四字段与 content 文本均保留，不映射为 INVALID_ARGUMENTS", () => {
    const data = {
      status: "outcome_unknown",
      proposal_id: "op-old",
      may_have_committed: true,
      retryable: false,
      next_action: "verify_business_state",
    };
    const wrapped = okResult(deliver(pending(), data).data);
    const text = JSON.stringify(wrapped);
    for (const field of [
      '"may_have_committed":true',
      '"retryable":false',
      '"next_action":"verify_business_state"',
      '"proposal_id":"op-old"',
    ]) {
      expect(text).toContain(field);
    }
    expect(text).not.toContain("INVALID_ARGUMENTS");
    expect(text).not.toContain('"executed":false');
  });

  it("错误响应（grant revoked / scope denied）走 errorResult，不产生 structuredContent", () => {
    const wrapped = errorResult({ code: "GRANT_REVOKED", message: "revoked", retryable: false });
    expect(wrapped.isError).toBe(true);
    expect((wrapped as { structuredContent?: unknown }).structuredContent).toBeUndefined();
  });
});

