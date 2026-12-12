import { randomBytes } from "node:crypto";
import { z } from "zod";
import { DEFAULT_MAX_BUCKETS } from "./security/rate-limit.js";
import { parseProxyUrl, type OutboundProxy } from "./net/proxy-fetch.js";

/**
 * 统一环境变量入口。所有配置必须经过这里校验，禁止在业务代码里直接读 process.env。
 *
 * 生产环境（NODE_ENV=production）强制要求真实密钥；开发/测试环境缺失密钥时
 * 生成临时随机值并告警，方便本地只跑 /health 与 /ready。
 */

const rawSchema = z.object({
  // P2-B2B-3.1：显式 `staging` 值（不再用「非 production」推断 Staging）。
  NODE_ENV: z.enum(["development", "test", "production", "staging"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  BASE_URL: z.string().url().default("http://localhost:3000"),

  /**
   * Remote Write 的三重显式开关（P2-B2B-3）。默认全部缺失 = 功能关闭；
   * 精确取值与 Production 硬拒逻辑见 `mcp-http/write-gate.ts`。
   */
  BREWPHASE_REMOTE_WRITE_ENABLE: z.string().optional(),
  BREWPHASE_DEPLOYMENT_KIND: z.string().optional(),
  BREWPHASE_STAGING_BASE_URL: z.string().optional(),
  /** 紧急回滚：'1' 立即关闭写能力，无需改其他配置或重启授权。 */
  BREWPHASE_REMOTE_WRITE_KILL_SWITCH: z.string().optional(),
  /** P2-B2B-5.3C：Kill Switch 运维入口令牌（未配置 = 入口不存在）。 */
  BREWPHASE_OPERATOR_TOKEN: z.string().optional(),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),

  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),

  JWT_SIGNING_KEY: z.string().optional(),
  JWT_SIGNING_KEY_PREVIOUS: z.string().optional(),
  SESSION_TOKEN_PEPPER: z.string().optional(),

  /**
   * 浏览器授权 Cookie（`bp_mcp_bs`）的签名密钥。≥32 字节，独立于 JWT 密钥。
   *
   * **可选，且刻意不参与启动断言**：Cloud 目前同时服务 Desktop 登录
   * （`/oauth/*` 与 `/auth/*`）。把这条设成必填会让「只跑 Desktop 登录的
   * 部署」因为一个尚未启用的 MCP 能力而起不来——那是把新功能的门禁
   * 变成了旧功能的故障。
   *
   * 正确纪律是：**C2 挂载 `/mcp/oauth/*` 路由时，缺这个值就不注册那些路由**
   * （fail-closed 在能力边界上，而不是在整个进程上）。本阶段只提供
   * `assertBrowserSessionKey()`，谁用它谁负责。
   */
  MCP_BROWSER_SESSION_KEY: z.string().optional(),

  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().default(900),
  REFRESH_SESSION_TTL_SECONDS: z.coerce.number().int().positive().default(60 * 60 * 24 * 30),
  OAUTH_TRANSACTION_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  OAUTH_CODE_TTL_SECONDS: z.coerce.number().int().positive().default(60),

  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX_AUTHORIZE: z.coerce.number().int().positive().default(30),
  RATE_LIMIT_MAX_TOKEN: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_MAX_AUTH: z.coerce.number().int().positive().default(30),
  /**
   * `POST /mcp`的**独立**限流桶。
   *
   * 与浏览器授权（30/min）、token（20/min）分开：MCP 客户端在一个会话里会
   * 连续 `server/discover` → `tools/list` → 多次 `tools/call`，正常频率高一个
   * 量级；共用桶会让一次浏览器授权的浏览行为挤掉客户端的调用额度（或反之）。
   * 120/min 是「客户端一次会话的合理突发 + 限住单 IP 放大」的折中。
   */
  RATE_LIMIT_MAX_MCP: z.coerce.number().int().positive().default(120),

  CORS_ORIGINS: z.string().default(""),
  TRUST_PROXY: z
    .string()
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // 可信代理层数：XFF 右端跳过 N 个条目后取客户端 IP（默认 1 = 单层反代）
  TRUST_PROXY_HOPS: z.coerce.number().int().min(1).max(5).default(1),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),

  /**
   * 出网代理（设计 §9.2）：**只在这里解析一次**，业务代码不再读 `process.env`。
   * 四个变量按 `HTTPS_PROXY > https_proxy > HTTP_PROXY > http_proxy` 取第一个非空值；
   * `NO_PROXY` 同理（`NO_PROXY > no_proxy`）。大小写同时存在且不一致时大写胜出并告警。
   */
  HTTPS_PROXY: z.string().optional(),
  https_proxy: z.string().optional(),
  HTTP_PROXY: z.string().optional(),
  http_proxy: z.string().optional(),
  NO_PROXY: z.string().optional(),
  no_proxy: z.string().optional(),

  /**
   * 受信 AS / RS 标识符（逗号分隔），只用于 [ID §10.1] 身份冲突检查（设计 §3.2）。
   * 来自配置、不来自任何网络输入；格式在 `loadEnv` 里 fail-fast 校验。
   */
  MCP_TRUSTED_PEER_IDENTIFIERS: z.string().default(""),

  /**
   * 期望的 Gateway 副本数（协议 §12.2）。
   *
   * **只允许 1**。WSS 连接只存在于某一台实例的内存里，两个副本各自维护
   * 一份路由表，于是「设备连到 A、请求打到 B」表现为 `DEVICE_OFFLINE`
   * ——看起来像设备掉线，实际是部署错误。
   *
   * 这在应用层**无法技术强制**（运维仍可能误配），所以这里是「启动断言 +
   * 就绪探测里的 instance_id」两层约束，而不是一个能自动纠正的东西。
   */
  GATEWAY_EXPECTED_REPLICAS: z.coerce.number().int().positive().default(1),

  /**
   * WSS Upgrade 允许的 `Host`（逗号分隔）。
   *
   * 留空时从 `BASE_URL` 的 host 推导——正常部署只有这一个公网主机名。
   * 只有「反代不改写 Host 且后端需要接受另一个名字」时才需要显式配。
   *
   * **绝不用 `X-Forwarded-Host` 兜底**：那是客户端可写的。
   */
  GATEWAY_ALLOWED_HOSTS: z.string().default(""),

  // Provider 端点覆盖（测试/私有化部署用）
  GOOGLE_AUTH_URL: z.string().url().optional(),
  GOOGLE_TOKEN_URL: z.string().url().optional(),
  GOOGLE_JWKS_URL: z.string().optional(),
  GOOGLE_ISSUER: z.string().optional(),
  GITHUB_AUTH_URL: z.string().url().optional(),
  GITHUB_TOKEN_URL: z.string().url().optional(),
  GITHUB_API_BASE: z.string().optional(),
});

export type Env = {
  nodeEnv: "development" | "test" | "production" | "staging";
  isProduction: boolean;
  port: number;
  baseUrl: string;
  databaseUrl: string;
  /** P2-B2B-3：Remote Write 开关原值；判定统一由 write-gate 完成。 */
  remoteWriteEnable: string | undefined;
  deploymentKind: string | undefined;
  stagingBaseUrl: string | undefined;
  remoteWriteKillSwitch: string | undefined;
  /** P2-B2B-5.3C：运维令牌；未配置时 /internal/remote-write/* 一律 404。 */
  operatorToken?: string | undefined;

  googleClientId: string | undefined;
  googleClientSecret: string | undefined;
  githubClientId: string | undefined;
  githubClientSecret: string | undefined;

  jwtSigningKey: string;
  jwtSigningKeyPrevious: string | undefined;
  sessionTokenPepper: string;
  /**
   * 浏览器授权 Cookie 的签名密钥。`undefined` = 该能力未配置。
   *
   * 与 `jwtSigningKey` 分开：共用一个密钥会让「Cookie 签名」与「token 签名」
   * 互为伪装面（拿到其中一个就能伪造另一个的签名输入）。
   */
  mcpBrowserSessionKey: string | undefined;

  accessTokenTtlSeconds: number;
  refreshSessionTtlSeconds: number;
  oauthTransactionTtlSeconds: number;
  oauthCodeTtlSeconds: number;

  rateLimit: {
    windowMs: number;
    maxAuthorize: number;
    maxToken: number;
    maxAuth: number;
    /** `POST /mcp` 独立桶。 */
    maxMcp: number;
    /** 桶数量硬上限（生产恒为 DEFAULT_MAX_BUCKETS，仅供测试注入小值）。 */
    maxBuckets: number;
  };

  corsOrigins: string[];
  trustProxy: boolean;
  /** XFF 右端跳过的可信代理条目数（1 = 单层反代）。 */
  trustProxyHops: number;
  logLevel: "debug" | "info" | "warn" | "error";

  /**
   * 出网代理（设计 §9.2）。由 `loadEnv()` **唯一**解析；Provider fetch 与
   * CIMD pinned 请求都消费它，业务代码不再各自读 `process.env`。
   */
  outboundProxy: OutboundProxy;
  /**
   * 受信 AS / RS 标识符（[ID §10.1] 身份冲突检查的比较对象）。
   * 只来自配置；每个条目必须是绝对 http(s) URL，否则启动即拒绝。
   */
  mcpTrustedPeerIdentifiers: readonly string[];

  /** Remote MCP 单实例约束与 WSS 主机白名单（协议 §12.2）。 */
  gateway: {
    expectedReplicas: number;
    allowedHosts: string[];
  };

  googleAuthUrl: string;
  googleTokenUrl: string;
  googleJwksUrl: string;
  googleIssuer: string;
  githubAuthUrl: string;
  githubTokenUrl: string;
  githubApiBase: string;
};

function warn(message: string): void {
  console.warn(`[env] ${message}`);
}

/**
 * `BASE_URL` 只能是一个 origin。
 *
 * 不吞掉错误、不做归一化：形态不合规意味着部署配置与设计不符，改配置比让
 * 三处 issuer 各自解释同一个字符串安全得多。
 *
 * **校验必须落在原始字符串上**。`new URL()` 会先做
 * 路径规范化，于是 `/api/..`、`/..`、`/%2e%2e`、`/a/%2E%2E` 的 `pathname`
 * 全都是 `/` ——只查 `pathname` 会把「带路径的 BASE_URL」当成纯 origin 放行。
 * 而 `loadEnv()` 保留的是**原始字符串**，它会原样变成 JWT 的 `iss`、授权响应
 * 的 `iss` 和 metadata 的 `issuer`：三处仍然一致，但都不是一个 origin。
 */
function assertIssuerBaseUrl(baseUrl: string): void {
  const found: string[] = [];

  /**
   * scheme 与 authority 在**解析之前**手工切出来。
   *
   * 不用 `split(":")`：IPv6 字面量（`[::1]`）的 authority 里本来就有冒号。
   * 也不靠 `pathname` 反推：`https:///api` 会被解析成 host `api`（authority
   * 其实是空的），规范化已经把原始形态抹掉了。
   */
  const parts = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([\s\S]*)$/.exec(baseUrl);
  if (!parts) {
    throw new Error(
      "[env] BASE_URL must be an absolute URL (scheme://host[:port], nothing else)",
    );
  }
  // 第二组必然参与匹配（`([\s\S]*)` 可以是空串），`?? ""` 只是为了满足
  // noUncheckedIndexedAccess 而不引入非空断言。
  const afterScheme = parts[2] ?? "";

  const authorityEnd = afterScheme.search(/[/\\?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  const rest = authorityEnd === -1 ? "" : afterScheme.slice(authorityEnd);

  // authority 之后只允许什么都没有：调用方已经去掉尾部斜杠，所以此刻出现的内容
  // 一定是真路径 / 查询 / 片段，而不是「合法的根路径」。点段（`.` / `..`）和
  // 百分号编码的点段都活在这一段里，一并被挡掉。
  if (authority === "") found.push("an empty authority");
  if (rest !== "") {
    const queryAt = rest.indexOf("?");
    const fragmentAt = rest.indexOf("#");
    const pathEnd = [queryAt, fragmentAt].filter((i) => i !== -1).sort((a, b) => a - b)[0] ?? rest.length;
    const path = rest.slice(0, pathEnd);

    // 反斜杠单独点名：WHATWG 把它当路径分隔符，`https://host\api` 等价于
    // `https://host/api`，但原始 issuer 里留着的是一个反斜杠。
    if (path !== "" && path !== "/") {
      found.push(path.includes("\\") ? `a backslash path "${path}"` : `path "${path}"`);
    }
    if (queryAt !== -1) found.push("a query string");
    if (fragmentAt !== -1) found.push("a fragment");
  }

  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("[env] BASE_URL must be an absolute URL");
  }

  // `https://@host` 的 username / password 都是空串，只看 URL 字段会漏掉它；
  // 原始 authority 里有 `@` 就已经是 userinfo 语法了。
  if (authority.includes("@") || url.username !== "" || url.password !== "") {
    found.push("userinfo");
  }
  if (found.length === 0) return;

  throw new Error(
    `[env] BASE_URL must be an origin only (no path, query or fragment): found ${found.join(", ")}.\n` +
      `  It is used verbatim as the JWT iss, the OAuth "iss" response parameter and the\n` +
      `  Authorization Server Metadata issuer; normalising it would make those three disagree.`,
  );
}

function enforceProductionSecrets(
  input: Record<string, string | undefined>,
  baseUrl: string,
): void {
  const problems: string[] = [];
  const jwtKey = input.JWT_SIGNING_KEY;
  if (!jwtKey) {
    problems.push("JWT_SIGNING_KEY is required in production");
  } else if (jwtKey.length < 32) {
    problems.push("JWT_SIGNING_KEY must be at least 32 characters");
  }
  const pepper = input.SESSION_TOKEN_PEPPER;
  if (!pepper) {
    problems.push("SESSION_TOKEN_PEPPER is required in production");
  } else if (pepper.length < 16) {
    problems.push("SESSION_TOKEN_PEPPER must be at least 16 characters");
  }
  if (!input.GOOGLE_CLIENT_ID || !input.GOOGLE_CLIENT_SECRET) {
    problems.push("GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are required in production");
  }
  if (!input.GITHUB_CLIENT_ID || !input.GITHUB_CLIENT_SECRET) {
    problems.push("GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET are required in production");
  }
  // 用解析后的值判断：BASE_URL 有 http://localhost:3000 的默认值，若只看原始输入，
  // 生产环境漏配 BASE_URL 会静默把 JWT iss 与 Provider 回调指向 localhost。
  if (!baseUrl.startsWith("https://")) {
    problems.push("BASE_URL must be an explicitly set https URL in production");
  }
  if (problems.length > 0) {
    throw new Error(
      `[env] refusing to start in production:\n  - ${problems.join("\n  - ")}`,
    );
  }
}

/**
 * 解析出网代理（设计 §9.2）。
 *
 * **只在这里读代理环境变量**：`resolveProviderFetch` / `resolvePinnedProxy`
 * / `createCimdDeps` 全部消费返回值，不再各自读 `process.env`。
 *
 * 优先级与现行 `resolveProviderFetch` 一致：
 * `HTTPS_PROXY > https_proxy > HTTP_PROXY > http_proxy`，`NO_PROXY > no_proxy`。
 * 大小写同时出现且**取值不同**时大写胜出并告警一次——「配了小写以为生效、
 * 实际被大写盖掉」是最难查的一类代理故障。
 *
 * 解析失败（如 `socks5://`）不抛错：记为 `scheme: "unsupported"`，由消费方
 * 决定处置（Provider 告警后直连；CIMD 硬失败）。
 */
function resolveOutboundProxy(input: Record<string, string | undefined>): OutboundProxy {
  const warnCaseConflict = (upper: string, lower: string): void => {
    const hi = input[upper];
    const lo = input[lower];
    if (hi === undefined || lo === undefined) return;
    if (hi.trim() === lo.trim()) return;
    warn(`${upper} and ${lower} are both set and differ — ${upper} wins`);
  };
  warnCaseConflict("HTTPS_PROXY", "https_proxy");
  warnCaseConflict("HTTP_PROXY", "http_proxy");

  const pick = (...names: string[]): string | undefined => {
    for (const name of names) {
      const value = input[name];
      if (value !== undefined && value.trim() !== "") return value;
    }
    return undefined;
  };

  const raw = pick("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy");
  const noProxy = pick("NO_PROXY", "no_proxy") ?? "";
  if (!raw) return { url: null, noProxy, scheme: "http" };

  const parsed = parseProxyUrl(raw);
  if (!parsed) return { url: raw, noProxy, scheme: "unsupported" };
  return { url: raw, noProxy, scheme: parsed.protocol === "https:" ? "https" : "http" };
}

/**
 * 解析受信 AS / RS 标识符（[ID §10.1] 身份冲突检查的比较对象）。
 *
 * **fail-fast**：格式错误的条目永远匹配不上任何 client_id，于是「你以为配了
 * 防护、实际一条都没生效」——那比启动失败危险得多。
 *
 * 每个条目必须是**绝对 http(s) URL**（与 issuer / MCP resource 同形）。
 * 回显取值：这些是公开标识符（不是凭据），且操作者需要看到自己写错了什么。
 */
function parseTrustedPeerIdentifiers(raw: string): string[] {
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  for (const entry of entries) {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error(
        `[env] MCP_TRUSTED_PEER_IDENTIFIERS entry is not an absolute URL: "${entry}"`,
      );
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(
        `[env] MCP_TRUSTED_PEER_IDENTIFIERS entry must be an http(s) URL: "${entry}"`,
      );
    }
  }
  return entries;
}

export function loadEnv(input: Record<string, string | undefined>): Env {
  let parsed: z.infer<typeof rawSchema>;
  try {
    parsed = rawSchema.parse(input);
  } catch (error) {
    // 默认的 ZodError 只给一行 JSON，本地起服务时几乎无法定位。这里翻译成
    // 「变量名 + 原因」的清单，并且只列变量名，绝不回显任何值。
    if (error instanceof z.ZodError) {
      const problems = error.issues.map((issue) => {
        const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${field}: ${issue.message}`;
      });
      throw new Error(
        `[env] invalid configuration — check cloud/.env or the process environment:\n  - ${problems.join("\n  - ")}`,
      );
    }
    throw error;
  }

  if (parsed.NODE_ENV === "production") {
    enforceProductionSecrets(input, parsed.BASE_URL.replace(/\/+$/, ""));
  }

  let jwtSigningKey = parsed.JWT_SIGNING_KEY;
  if (!jwtSigningKey) {
    if (parsed.NODE_ENV === "production") {
      throw new Error("[env] JWT_SIGNING_KEY missing"); // 不可达，双保险
    }
    jwtSigningKey = randomBytes(48).toString("base64");
    warn(`JWT_SIGNING_KEY not set — generated an ephemeral key. Sessions will not survive restarts.`);
  }

  let sessionTokenPepper = parsed.SESSION_TOKEN_PEPPER;
  if (!sessionTokenPepper) {
    if (parsed.NODE_ENV === "production") {
      throw new Error("[env] SESSION_TOKEN_PEPPER missing"); // 不可达，双保险
    }
    sessionTokenPepper = randomBytes(32).toString("base64");
    warn(`SESSION_TOKEN_PEPPER not set — generated an ephemeral pepper.`);
  }

  // Access Token TTL 钳制在 10–15 分钟。
  const accessTtl = Math.min(900, Math.max(600, parsed.ACCESS_TOKEN_TTL_SECONDS));
  if (accessTtl !== parsed.ACCESS_TOKEN_TTL_SECONDS) {
    warn(`ACCESS_TOKEN_TTL_SECONDS clamped to ${accessTtl} (allowed range 600-900).`);
  }

  const corsOrigins = parsed.CORS_ORIGINS.split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const baseUrl = parsed.BASE_URL.replace(/\/+$/, "");

  /**
   * Issuer 形态校验。
   *
   * `baseUrl` 同时充当三处**必须逐字符相同**的值：JWT 的 `iss`、OAuth 授权
   * 响应里的 `iss` 参数、以及 Discovery 元数据的 `issuer`。RFC 8414 还要求
   * `issuer` 不带 path / query / fragment。
   *
   * 所以不合规的形态在启动时就拒掉，而不是在元数据层用
   * `new URL(baseUrl).origin` 归一化——那会让「元数据声明的 issuer」与
   * 「JWT 里签的 iss」变成两个不同的字符串，而客户端正是靠它们相等来决定
   * 要不要信任这次授权。
   */
  assertIssuerBaseUrl(baseUrl);

  /**
   * 单实例启动断言（协议 §12.2）。
   *
   * 拒绝启动而不是「警告后照跑」：多副本下 Remote 会以 `DEVICE_OFFLINE`
   * 的形式随机失败，那种故障最难查——设备明明在线、日志里也没有错误，
   * 只有大约一半的请求会「设备离线」。宁可起不来。
   */
  if (parsed.GATEWAY_EXPECTED_REPLICAS !== 1) {
    throw new Error(
      `[env] GATEWAY_EXPECTED_REPLICAS must be 1 for Remote MCP Phase 1.2–1.3.\n` +
        `  Got ${parsed.GATEWAY_EXPECTED_REPLICAS}. A shared routing table (Phase 1.4 / Redis)\n` +
        `  is required before running more than one replica: WSS connections live in a single\n` +
        `  process's memory, so a request landing on another replica shows up as DEVICE_OFFLINE.`,
    );
  }

  // WSS 的 Host 白名单：显式配置优先，否则从 BASE_URL 推导（正常部署只有一个公网名）。
  const allowedHosts = parsed.GATEWAY_ALLOWED_HOSTS.split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  if (allowedHosts.length === 0) {
    try {
      allowedHosts.push(new URL(baseUrl).host.toLowerCase());
    } catch {
      // BASE_URL 已被 zod 校验为 url，这里不可达；留空等于「不校验」，
      // 由 createLinkServer 的注释说明为什么空数组只在测试里可以接受。
    }
  }

  return {
    nodeEnv: parsed.NODE_ENV,
    isProduction: parsed.NODE_ENV === "production",
    port: parsed.PORT,
    baseUrl,
    databaseUrl: parsed.DATABASE_URL,
    // P2-B2B-3：原样透出开关字段，由 write-gate 纯函数判定（这里不做业务判断）。
    remoteWriteEnable: parsed.BREWPHASE_REMOTE_WRITE_ENABLE,
    deploymentKind: parsed.BREWPHASE_DEPLOYMENT_KIND,
    stagingBaseUrl: parsed.BREWPHASE_STAGING_BASE_URL,
    remoteWriteKillSwitch: parsed.BREWPHASE_REMOTE_WRITE_KILL_SWITCH,
    operatorToken: parsed.BREWPHASE_OPERATOR_TOKEN,

    googleClientId: parsed.GOOGLE_CLIENT_ID,
    googleClientSecret: parsed.GOOGLE_CLIENT_SECRET,
    githubClientId: parsed.GITHUB_CLIENT_ID,
    githubClientSecret: parsed.GITHUB_CLIENT_SECRET,

    jwtSigningKey,
    jwtSigningKeyPrevious: parsed.JWT_SIGNING_KEY_PREVIOUS,
    sessionTokenPepper,
    // 长度不足的情况**不在这里报错**：那会在开发环境把整进程拦下。
    // 真正使用它的地方（assertBrowserSessionKey）会 fail-closed。
    mcpBrowserSessionKey: parsed.MCP_BROWSER_SESSION_KEY,

    accessTokenTtlSeconds: accessTtl,
    refreshSessionTtlSeconds: parsed.REFRESH_SESSION_TTL_SECONDS,
    oauthTransactionTtlSeconds: parsed.OAUTH_TRANSACTION_TTL_SECONDS,
    oauthCodeTtlSeconds: parsed.OAUTH_CODE_TTL_SECONDS,

    rateLimit: {
      windowMs: parsed.RATE_LIMIT_WINDOW_MS,
      maxAuthorize: parsed.RATE_LIMIT_MAX_AUTHORIZE,
      maxToken: parsed.RATE_LIMIT_MAX_TOKEN,
      maxAuth: parsed.RATE_LIMIT_MAX_AUTH,
      maxMcp: parsed.RATE_LIMIT_MAX_MCP,
      // 刻意不从环境变量读：桶上限是防御性常量，不该被部署配置放大。
      maxBuckets: DEFAULT_MAX_BUCKETS,
    },

    corsOrigins,
    trustProxy: parsed.TRUST_PROXY,
    trustProxyHops: parsed.TRUST_PROXY_HOPS,
    logLevel: parsed.LOG_LEVEL,

    // 代理与受信标识符都在这里**显式**解析一次（设计 §9.2）；启动日志由
    // `createContextFromProcessEnv()` 记录（脱敏，见 `describeOutboundProxy`）。
    outboundProxy: resolveOutboundProxy(input),
    mcpTrustedPeerIdentifiers: parseTrustedPeerIdentifiers(parsed.MCP_TRUSTED_PEER_IDENTIFIERS),

    gateway: {
      expectedReplicas: parsed.GATEWAY_EXPECTED_REPLICAS,
      allowedHosts,
    },

    googleAuthUrl:
      parsed.GOOGLE_AUTH_URL ?? "https://accounts.google.com/o/oauth2/v2/auth",
    googleTokenUrl: parsed.GOOGLE_TOKEN_URL ?? "https://oauth2.googleapis.com/token",
    googleJwksUrl: parsed.GOOGLE_JWKS_URL ?? "https://www.googleapis.com/oauth2/v3/certs",
    googleIssuer: parsed.GOOGLE_ISSUER ?? "https://accounts.google.com",
    githubAuthUrl: parsed.GITHUB_AUTH_URL ?? "https://github.com/login/oauth/authorize",
    githubTokenUrl: parsed.GITHUB_TOKEN_URL ?? "https://github.com/login/oauth/access_token",
    githubApiBase: parsed.GITHUB_API_BASE ?? "https://api.github.com",
  };
}

export function isProviderConfigured(env: Env, provider: "google" | "github"): boolean {
  if (provider === "google") {
    return Boolean(env.googleClientId && env.googleClientSecret);
  }
  return Boolean(env.githubClientId && env.githubClientSecret);
}
