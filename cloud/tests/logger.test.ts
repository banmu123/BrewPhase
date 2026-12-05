import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger, redact } from "../src/logger.js";

/**
 * 日志脱敏的边界。
 *
 * 两条同时成立才算合格：
 * 1. 所有凭证类字段（code / token / secret / verifier / nonce …）必须脱敏；
 * 2. `errorCode` / `statusCode` / `requestId` 这类排查字段必须可观测。
 *
 * 旧实现用子串匹配 `code`，把 `errorCode` 一起打成 `[redacted]`，
 * 生产事故里反而看不见错误分类。
 */

const SENSITIVE_KEYS = [
  "token",
  "accessToken",
  "refreshToken",
  "refresh_token",
  "idToken",
  "deviceToken",
  "device_token",
  "authorization",
  "cookie",
  "password",
  "clientSecret",
  "code",
  "authCode",
  "authorization_code",
  "codeVerifier",
  "verifier",
  "nonce",
];

const PRESERVED_KEYS = [
  "errorCode",
  "statusCode",
  "requestId",
  "traceId",
  "tool",
  "status",
  "durationMs",
  "grantId",
  "jti",
  "userId",
];

const SENTINEL = "SENTINEL_d3f7c1a9_do_not_log";

describe("redact 键名判定", () => {
  it.each(SENSITIVE_KEYS)("敏感字段 %s 被脱敏", (key) => {
    expect(redact({ [key]: SENTINEL })).toEqual({ [key]: "[redacted]" });
  });

  it.each(PRESERVED_KEYS)("排查字段 %s 保留原值", (key) => {
    expect(redact({ [key]: SENTINEL })).toEqual({ [key]: SENTINEL });
  });

  it("errorCode 保留，但同一对象里的 accessToken 仍被脱敏", () => {
    const out = redact({ errorCode: "USER_MISMATCH", accessToken: SENTINEL });
    expect(out).toEqual({ errorCode: "USER_MISMATCH", accessToken: "[redacted]" });
  });

  it("嵌套对象与数组递归脱敏，保留字段不受影响", () => {
    const out = redact({
      outer: { refreshToken: SENTINEL, statusCode: 403 },
      list: [{ token: SENTINEL }, { errorCode: "GRANT_REVOKED" }],
    });
    expect(out).toEqual({
      outer: { refreshToken: "[redacted]", statusCode: 403 },
      list: [{ token: "[redacted]" }, { errorCode: "GRANT_REVOKED" }],
    });
  });

  it("普通字符串值不被改写", () => {
    expect(redact({ tool: "get_canvas" })).toEqual({ tool: "get_canvas" });
  });
});

describe("createLogger 输出", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("errorCode 可见，token / code 不可见", () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(String(line));
    });
    vi.spyOn(console, "error").mockImplementation((line: string) => {
      lines.push(String(line));
    });

    const logger = createLogger("debug");
    logger.info("mcp_tool_call", {
      tool: "search_records",
      status: "error",
      errorCode: "USER_MISMATCH",
      accessToken: SENTINEL,
      code: SENTINEL,
    });

    const text = lines.join("\n");
    expect(text).toContain("USER_MISMATCH");
    expect(text).toContain("search_records");
    expect(text).not.toContain(SENTINEL);
  });
});
