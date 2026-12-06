import { describe, expect, it } from "vitest";
import type { Database } from "../../src/db/client.js";
import type { Logger } from "../../src/logger.js";
import type { ConnectionRegistry } from "../../src/link/connection-registry.js";
import { computeDeadline, createForwarder } from "../../src/link/forwarder.js";
import { REMOTE_HARD_DEADLINE_MS, REMOTE_TOOL_BUDGET_MS } from "../../src/link/schemas.js";

/**
 * `computeDeadline` 的预算语义与非有限值防御（协议运行时 §7.2，Phase 3.3）。
 *
 * 这一组锁的是「非法时间输入不能让请求逃过超时」：
 *
 * - `clientDeadline = NaN` 曾让 `Math.min(budgeted, NaN) = NaN`，进而
 *   `deadlineMono = NaN`、`sweep` 的 `nowMono >= NaN` 恒 false——**永不清超时**；
 * - 服务端自己的时钟与配置（`nowMs` / 预算参数）非有限则直接 `RangeError`
 *   （fail-fast），不静默回退；
 * - 15 秒默认预算与 30 秒绝对上限是协议事实，任何注入都压不破。
 *
 * 纯函数测试：不碰数据库、不碰 socket、不等真实时间。
 */

/** 一个合法的 epoch 基准（刻意不用 `Date.now()`，让断言是精确等式）。 */
const NOW = 100_000;

describe("A. 默认预算", () => {
  it("不传任何参数 → now + 15 秒，且不超过 now + 30 秒硬上限", () => {
    const deadline = computeDeadline({ nowMs: NOW });
    expect(deadline).toBe(NOW + 15_000);
    expect(deadline).toBe(NOW + REMOTE_TOOL_BUDGET_MS);
    expect(deadline).toBeLessThanOrEqual(NOW + 30_000);
    expect(deadline).toBeLessThanOrEqual(NOW + REMOTE_HARD_DEADLINE_MS);
  });

  it("常量本身冻结为 15_000 / 30_000（协议事实，改动即协议变更）", () => {
    expect(REMOTE_TOOL_BUDGET_MS).toBe(15_000);
    expect(REMOTE_HARD_DEADLINE_MS).toBe(30_000);
  });
});

describe("B. 自定义提前截止（只收紧）", () => {
  it("更早的有限 clientDeadline 被采纳", () => {
    expect(computeDeadline({ nowMs: NOW, clientDeadline: NOW + 3_000 })).toBe(NOW + 3_000);
  });
});

describe("C. 不能延长预算", () => {
  it("晚于服务端截止的 clientDeadline 被忽略，仍取 15 秒预算", () => {
    expect(computeDeadline({ nowMs: NOW, clientDeadline: NOW + 40_000 })).toBe(NOW + 15_000);
    expect(computeDeadline({ nowMs: NOW, clientDeadline: NOW + 40_000 })).toBeLessThanOrEqual(
      NOW + REMOTE_HARD_DEADLINE_MS,
    );
  });
});

describe("D. NaN clientDeadline", () => {
  it("忽略非法提示，返回有限的服务端截止时间", () => {
    const deadline = computeDeadline({ nowMs: NOW, clientDeadline: NaN });
    expect(deadline).toBe(NOW + 15_000);
    expect(Number.isFinite(deadline)).toBe(true);
  });

  it("派生出的 deadlineMono 也是有限的（NaN 不会漏进超时判断）", () => {
    const deadline = computeDeadline({ nowMs: NOW, clientDeadline: NaN });
    const deadlineMono = 1_000 + (deadline - NOW); // 形如 forwarder 的 nowMono() + (deadlineMs - nowMs)
    expect(Number.isFinite(deadlineMono)).toBe(true);
    // 超时判断 `nowMono >= deadlineMono` 在预算耗尽后必须成立。
    expect(1_000 + 15_001).toBeGreaterThanOrEqual(deadlineMono);
  });
});

describe("E. Infinity clientDeadline", () => {
  it("正 Infinity 不延长预算（否则就是「永不超时」）", () => {
    const deadline = computeDeadline({ nowMs: NOW, clientDeadline: Number.POSITIVE_INFINITY });
    expect(deadline).toBe(NOW + 15_000);
    expect(Number.isFinite(deadline)).toBe(true);
  });

  it("负 Infinity 作为非法提示同样忽略（不制造一个早已过期的截止）", () => {
    const deadline = computeDeadline({ nowMs: NOW, clientDeadline: Number.NEGATIVE_INFINITY });
    expect(deadline).toBe(NOW + 15_000);
    expect(Number.isFinite(deadline)).toBe(true);
  });
});

describe("F. 已经过期的有限 clientDeadline", () => {
  it("clamp 到 now（立即截止），不返回早于 now 的值", () => {
    const deadline = computeDeadline({ nowMs: NOW, clientDeadline: NOW - 10_000 });
    expect(deadline).toBe(NOW);
    // 「立即截止」= 剩余预算为 0：下一次 sweep（nowMono 严格前进）即命中。
    expect(deadline - NOW).toBe(0);
  });
});

describe("G. clientDeadline 恰好等于 now", () => {
  it("立即截止（不允许继续执行）", () => {
    const deadline = computeDeadline({ nowMs: NOW, clientDeadline: NOW });
    expect(deadline).toBe(NOW);
  });
});

describe("H. 30 秒绝对硬上限", () => {
  it("注入大于 30 秒的工具预算 → 仍压到 now + 30 秒", () => {
    const deadline = computeDeadline({ nowMs: NOW, toolBudgetMs: 120_000 });
    expect(deadline).toBe(NOW + 30_000);
    expect(deadline).toBe(NOW + REMOTE_HARD_DEADLINE_MS);
  });

  it("注入大于 30 秒的工具预算与 hardDeadlineMs → 仍压到 now + 30 秒", () => {
    // 两个参数一起调大，才能单独观察「30 秒绝对上限」这一项生效。
    const deadline = computeDeadline({ nowMs: NOW, toolBudgetMs: 60_000, hardDeadlineMs: 60_000 });
    expect(deadline).toBe(NOW + 30_000);
    expect(deadline).toBe(NOW + REMOTE_HARD_DEADLINE_MS);
  });

  it("注入小于 30 秒的 hardDeadlineMs → 允许收紧（只紧不松）", () => {
    expect(computeDeadline({ nowMs: NOW, hardDeadlineMs: 5_000 })).toBe(NOW + 5_000);
  });
});

describe("I. 服务端内部参数 fail-fast", () => {
  it("nowMs = NaN → RangeError（不产生 NaN 截止时间）", () => {
    expect(() => computeDeadline({ nowMs: NaN })).toThrow(RangeError);
  });

  it("toolBudgetMs = NaN → RangeError", () => {
    expect(() => computeDeadline({ nowMs: NOW, toolBudgetMs: NaN })).toThrow(RangeError);
  });

  it("hardDeadlineMs = NaN → RangeError", () => {
    expect(() => computeDeadline({ nowMs: NOW, hardDeadlineMs: NaN })).toThrow(RangeError);
  });

  it("Infinity 预算同样拒绝（静默回退会掩盖坏配置）", () => {
    expect(() => computeDeadline({ nowMs: NOW, toolBudgetMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(() => computeDeadline({ nowMs: NOW, hardDeadlineMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it("极端大的有限输入不会产生 Infinity deadline（30 秒上限项兜住和的溢出）", () => {
    const deadline = computeDeadline({
      nowMs: Number.MAX_VALUE,
      toolBudgetMs: Number.MAX_VALUE,
      hardDeadlineMs: Number.MAX_VALUE,
    });
    expect(Number.isFinite(deadline)).toBe(true);
    expect(deadline).not.toBe(Number.POSITIVE_INFINITY);
  });

  it("createForwarder 构造期就拒绝非有限预算配置（不等第一次派发）", () => {
    const deps = {
      db: {} as unknown as Database,
      logger: { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger,
      resource: "https://example.test/mcp",
      registry: {} as unknown as ConnectionRegistry,
      send: () => true,
    };
    expect(() => createForwarder({ ...deps, toolBudgetMs: NaN })).toThrow(RangeError);
    expect(() => createForwarder({ ...deps, hardDeadlineMs: Number.NaN })).toThrow(RangeError);
    // 合法配置照常构造（校验不误伤默认路径）。
    expect(() => createForwarder(deps)).not.toThrow();
  });
});
