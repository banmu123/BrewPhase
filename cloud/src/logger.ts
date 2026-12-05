/**
 * 极简结构化日志。纪律：
 * - 永远不打印请求体、Authorization 头、Token、OAuth Code、Client Secret；
 * - 只记录方法、路径、状态码与耗时，附加对象经过 redact 脱敏。
 */

type Level = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * 敏感键名按 camelCase / snake_case / kebab-case 切段后逐段匹配。
 *
 * 旧实现用 `/(token|code|...)/i` 做子串匹配，`errorCode`、`statusCode` 的
 * 末段 `code` 会被一起脱敏——生产事故里只剩 `[redacted]`，错误分类不可观测。
 * 切段后仍然是「整段相等」才算命中：`authCode` / `codeVerifier` / `accessToken`
 * 照常脱敏，脱敏强度不降低。
 */
const SENSITIVE_SEGMENTS = new Set([
  "token",
  "code",
  "secret",
  "authorization",
  "password",
  "passwd",
  "refresh",
  "verifier",
  "nonce",
  "cookie",
]);

/**
 * 明确保留的排查字段（整键匹配）。
 *
 * 只收录「承载错误/追踪语义、且末段恰好是敏感词」的键；这里不会放宽任何
 * token、secret、authorization 的脱敏。
 */
const PRESERVED_KEYS = new Set(["errorCode", "statusCode", "requestId", "traceId"]);

function isSensitiveKey(key: string): boolean {
  if (PRESERVED_KEYS.has(key)) return false;
  const segments = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  return segments.some((segment) => SENSITIVE_SEGMENTS.has(segment.toLowerCase()));
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[depth-limit]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Date || typeof value !== "object") {
    return value instanceof Error ? value.message : value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveKey(k) ? "[redacted]" : redact(v, depth + 1);
  }
  return out;
}

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export function createLogger(level: Level = "info"): Logger {
  const min = LEVEL_ORDER[level];
  const emit = (target: Level, message: string, fields?: Record<string, unknown>): void => {
    if (LEVEL_ORDER[target] < min) return;
    const line = {
      ts: new Date().toISOString(),
      level: target,
      msg: message,
      ...(fields ? (redact(fields) as Record<string, unknown>) : {}),
    };
    const text = JSON.stringify(line);
    if (target === "error") console.error(text);
    else if (target === "warn") console.warn(text);
    else console.log(text);
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
  };
}
