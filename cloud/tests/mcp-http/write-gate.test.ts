import { describe, expect, it } from "vitest";
import { writeDispatchRefusal } from "../../src/link/dispatch-guard.js";
import { evaluateRemoteWriteGate, type RemoteWriteGateInput } from "../../src/mcp-http/write-gate.js";

/** 完整开启所需的最小配置（仅用于派生反例）。 */
const STAGING_ON: RemoteWriteGateInput = {
  NODE_ENV: "staging",
  BASE_URL: "https://staging.example.test",
  BREWPHASE_REMOTE_WRITE_ENABLE: "staging-explicit",
  BREWPHASE_DEPLOYMENT_KIND: "staging-isolated",
  BREWPHASE_STAGING_BASE_URL: "https://staging.example.test",
};

describe("Cloud Remote Write Feature Gate（默认关闭 / Production 硬拒）", () => {
  it("全部条件满足（显式 staging）→ enabled", () => {
    expect(evaluateRemoteWriteGate(STAGING_ON)).toEqual({ enabled: true, reason: "enabled" });
  });

  it("配置完全缺失 → 关闭（先判环境：node_env_not_staging）", () => {
    expect(evaluateRemoteWriteGate({})).toEqual({
      enabled: false,
      reason: "node_env_not_staging",
    });
  });

  it("NODE_ENV=staging 但缺 enable flag → missing_enable_flag", () => {
    expect(evaluateRemoteWriteGate({ NODE_ENV: "staging" })).toEqual({
      enabled: false,
      reason: "missing_enable_flag",
    });
  });

  it("NODE_ENV 必须精确等于 staging：其他所有值一律拒绝（P2-B2B-3.1 收紧）", () => {
    const others: Array<string | undefined> = [
      "development",
      "test",
      "production",
      "staging ",
      "STAGING",
      "",
      "qa",
      undefined,
    ];
    for (const value of others) {
      const result = evaluateRemoteWriteGate({ ...STAGING_ON, NODE_ENV: value });
      expect(result.enabled, String(value)).toBe(false);
      // production 单独给硬拒原因；其余非 staging 给 node_env_not_staging。
      if (value === "production") expect(result.reason).toBe("production_forbidden");
      else if (value === undefined) expect(result.reason).toBe("node_env_not_staging");
    }
    // 仅当其余四项也齐备时，staging 才开启。
    expect(evaluateRemoteWriteGate({ ...STAGING_ON }).enabled).toBe(true);
  });

  it("普通布尔值 true/1/yes 不能开启（必须逐字 staging-explicit）", () => {
    for (const value of ["true", "1", "yes", "TRUE", "staging"]) {
      expect(
        evaluateRemoteWriteGate({ ...STAGING_ON, BREWPHASE_REMOTE_WRITE_ENABLE: value }).enabled,
      ).toBe(false);
    }
  });

  it("deployment kind 缺失/错误 → 关闭", () => {
    expect(
      evaluateRemoteWriteGate({ ...STAGING_ON, BREWPHASE_DEPLOYMENT_KIND: undefined }).reason,
    ).toBe("missing_deployment_kind");
    expect(
      evaluateRemoteWriteGate({ ...STAGING_ON, BREWPHASE_DEPLOYMENT_KIND: "development" }).reason,
    ).toBe("invalid_deployment_kind");
  });

  it("staging base URL 缺失或与 BASE_URL 不一致 → 关闭", () => {
    expect(
      evaluateRemoteWriteGate({ ...STAGING_ON, BREWPHASE_STAGING_BASE_URL: undefined }).reason,
    ).toBe("missing_staging_base_url");
    expect(
      evaluateRemoteWriteGate({
        ...STAGING_ON,
        BREWPHASE_STAGING_BASE_URL: "https://staging.example.test/",
      }).reason,
    ).toBe("base_url_mismatch");
  });

  it("Production 硬性拒绝，即使其他四项全部误设为开启", () => {
    const forced = evaluateRemoteWriteGate({ ...STAGING_ON, NODE_ENV: "production" });
    expect(forced).toEqual({ enabled: false, reason: "production_forbidden" });
  });

  it("紧急回滚开关 '1' 优先于全部开启条件（单点即时关闭）", () => {
    expect(
      evaluateRemoteWriteGate({ ...STAGING_ON, BREWPHASE_REMOTE_WRITE_KILL_SWITCH: "1" }),
    ).toEqual({ enabled: false, reason: "kill_switch" });
    // 其他值不触发回滚，但也不影响开启条件本身。
    expect(
      evaluateRemoteWriteGate({ ...STAGING_ON, BREWPHASE_REMOTE_WRITE_KILL_SWITCH: "0" }).enabled,
    ).toBe(true);
  });

  it("配置来源不可信（undefined/非法枚举）时绝不返回 enabled", () => {
    const cases: RemoteWriteGateInput[] = [
      { NODE_ENV: "staging" as never },
      { ...STAGING_ON, BREWPHASE_REMOTE_WRITE_ENABLE: "" },
      { ...STAGING_ON, BREWPHASE_DEPLOYMENT_KIND: "" },
    ];
    for (const input of cases) expect(evaluateRemoteWriteGate(input).enabled).toBe(false);
  });
});

/**
 * P2-B2B-3.2：写派发的结构前提（能力 × 开关）。
 *
 * 这四条是「旧 Desktop 不能收到写请求」的全部依据。它必须在**执行层**成立：
 * 只把工具从 tools/list 里藏起来不算，客户端缓存定义后直接 call 会绕过。
 */
describe("writeDispatchRefusal：写派发的结构前提", () => {
  const CAPS = ["tools.call", "cancel", "drain", "write.v1"];

  it("只读工具不受这两条限制（返回 null）", () => {
    expect(
      writeDispatchRefusal({ tool: "search_records", writeEnabled: false, capabilities: [] }),
    ).toBeNull();
  });

  it("开关关闭 → 拒绝（即使设备能力齐备）", () => {
    expect(
      writeDispatchRefusal({ tool: "create_record", writeEnabled: false, capabilities: CAPS }),
    ).toContain("disabled");
  });

  it("设备没有 write.v1 → 拒绝（即使开关打开）", () => {
    expect(
      writeDispatchRefusal({
        tool: "create_record",
        writeEnabled: true,
        capabilities: ["tools.call", "cancel", "drain"],
      }),
    ).toContain("write.v1");
  });

  it("两个条件都满足 → 允许", () => {
    expect(
      writeDispatchRefusal({ tool: "create_record", writeEnabled: true, capabilities: CAPS }),
    ).toBeNull();
  });
});
