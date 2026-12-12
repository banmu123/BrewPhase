import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import type { Logger } from "../logger.js";
import { recordAuthEvent, type AuthEventInput } from "../db/audit.js";
import { mcpGrants, mcpRefreshTokens, mcpSessions, users } from "../db/schema.js";
import { pepperedSha256Hex, randomToken } from "../security/crypto.js";
import {
  type AppError,
  invalidClient,
  invalidGrant,
  invalidRequest,
  invalidScope,
} from "../security/errors.js";
import { isMcpScope, orderMcpScopes, type McpScope } from "./constants.js";

/**
 * MCP OAuth 会话与 Refresh Token 服务。
 *
 * 这一层是**两层模型**的实现：`mcp_sessions` 是长期身份（`id` 就是 JWT 的
 * `sid`，授权时生成一次、跨刷新不变），`mcp_refresh_tokens` 是每代凭据。
 * 与 Desktop 登录的 `auth_sessions` **没有任何共享**——那张表把「会话身份」
 * 与「当前 refresh」放在同一行，轮换即改身份；这里刻意不那样做（设计 §9.2）。
 *
 * ## 三条不可动摇的规则
 *
 * 1. **`created_at` / `absolute_expires_at` 只在 INSERT 时写一次**。
 *    刷新只允许碰 `last_used_at`。任何一次「顺手更新」都会让 90 天绝对上限
 *    退化成「每次刷新续 90 天」，而这正是 1.3.0 设计的原始缺陷。
 * 2. **锁顺序恒为「先 refresh 行、后 session 行」**。反过来的话，两个并发刷新
 *    可能各自持有 session 锁再互等对方的 refresh 锁——死锁。统一「先细后粗」。
 * 3. **明文 token 只在本函数返回时出现一次**。库里只有哈希，审计只记原因，
 *    任何拒绝路径都不透露「token 是否存在 / 过期 / 已被消费」。
 */

/** 绝对期限：`absolute_expires_at = created_at + 90 days`（设计 §9.9）。 */
export const MCP_SESSION_ABSOLUTE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** 单代 Refresh Token 寿命上限：30 天，且被 Session 的绝对期限夹住。 */
export const MCP_REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * 重放宽限窗口。
 *
 * 与 Desktop 的 `REFRESH_REUSE_GRACE_MS` **数值相同但策略独立**：那边是
 * 「整族撤销」的窗口，这边是「整条 Session 撤销」的窗口，两者的调整理由
 * 完全不同，不共用一个常量以免将来改一处误伤另一处。
 */
export const MCP_REFRESH_REUSE_GRACE_MS = 30_000;

/**
 * MCP Refresh Token 的哈希域。
 *
 * **必须**与 Desktop 的 `"refresh-token"` 域分开：两套 token 都由同一个
 * `SESSION_TOKEN_PEPPER` 保护，若域相同，一条 Desktop refresh token 的哈希
 * 会与某条 MCP refresh token 的哈希在同一个值空间里——跨域重放就从「结构上
 * 不可能」变成「取决于两处表的查询顺序」。
 */
const MCP_REFRESH_HASH_DOMAIN = "mcp-refresh";

export function generateMcpRefreshToken(): string {
  return randomToken(32);
}

export function mcpRefreshTokenHash(pepper: string, rawToken: string): string {
  return pepperedSha256Hex(pepper, MCP_REFRESH_HASH_DOMAIN, rawToken);
}

/**
 * 所有拒绝路径共用的**固定文案**。
 *
 * 不区分「不存在 / 已过期 / 已被轮换 / 会话已撤销」：区分等于给出四条探针，
 * 攻击者据此能判断某个 token 是否曾经真实存在。具体原因只进 `meta`
 * （`serializeError` 只序列化 `code` 与 `message`，`meta` 不上线）与服务端日志。
 */
const INVALID_GRANT_MESSAGE = "refresh token is not valid";

/**
 * 创建路径的固定文案。
 *
 * 与上面分开：`createMcpSession` 的调用方此刻**没有** refresh token，
 * 错误却说「refresh token 无效」会把排障方向指向错误的一端。
 * 两边的 `code` 都是 `invalid_grant`（token 端点统一映射），只是描述诚实。
 */
const AUTHORIZATION_INVALID_MESSAGE = "authorization is not valid";

type RejectReason =
  | "unknown_token"
  | "token_expired"
  | "session_missing"
  | "session_revoked"
  | "session_expired"
  | "user_inactive"
  | "grant_revoked"
  // ---- C3a：Token Endpoint 的绑定与 scope 校验 ----
  //
  // 这四个都在**写任何状态之前**判定：错误客户端不能消费真正客户端的
  // Refresh Token，错误 scope 也不能把旧代消费掉之后才报错。
  | "client_mismatch"
  | "resource_mismatch"
  | "invalid_scope"
  | "no_scope";
/** 仅用于事务内结论 → 服务端 meta；对外文案恒为 `INVALID_GRANT_MESSAGE`。 */
type RotationRejectReason = RejectReason | "grace_reuse" | "reuse_detected";

function rejectRefresh(reason: RotationRejectReason): AppError {
  return invalidGrant(INVALID_GRANT_MESSAGE, { mcpOAuth: true, reason });
}

function rejectAuthorization(reason: RejectReason): AppError {
  return invalidGrant(AUTHORIZATION_INVALID_MESSAGE, { mcpOAuth: true, reason });
}

export interface McpOAuthDeps {
  db: Database;
  /** 与 Desktop 登录共用同一个值；哈希域不同（见上）。 */
  pepper: string;
  /** 可选：审计失败时记一条固定诊断（不含任何 token / 凭据）。 */
  logger?: Pick<Logger, "warn"> | undefined;
  /**
   * 可注入时钟。
   *
   * 90 天绝对期限的验收必须能「跨 4 个 30 天窗口」，真实等待不可能。
   * 服务内部**不出现 `new Date()`**（只在这里兜底一次），否则时间相关的
   * 用例就只能靠 sleep，而 sleep 既慢又不确定。
   */
  now?: (() => Date) | undefined;
}

/**
 * 事务外的审计：**失败不影响已经落库的凭据**（C3a）。
 *
 * 审计是记账，不是授权的前置条件。把它做成阻断式，会出现「Session 已提交、
 * token 已生成，但审计插入失败 → 500 → 客户端拿不到 token」——凭据还在库里，
 * 客户端却永远丢了它。失败只记一条不含上下文的告警。
 */
async function auditOrIgnore(deps: McpOAuthDeps, input: AuthEventInput): Promise<void> {
  try {
    await recordAuthEvent(deps.db, input);
  } catch {
    deps.logger?.warn("mcp_audit_failed", { eventType: input.eventType });
  }
}

function readClock(deps: McpOAuthDeps): Date {
  return deps.now ? deps.now() : new Date();
}

function earliest(a: Date, b: Date): Date {
  return a.getTime() <= b.getTime() ? a : b;
}

// ---------------------------------------------------------------------------
// 创建：一次授权 = 一条 Session + 第一代 Refresh Token
// ---------------------------------------------------------------------------

export interface CreateMcpSessionInput {
  userId: string;
  grantId: string;
  /** 用户**实际勾选**的 scope（consent 页可能已收窄）。 */
  issuedScope: readonly string[];
  ipHash?: string | undefined;
  userAgent?: string | undefined;
  /**
   * 是否创建第一代 Refresh Token。
   *
   * **只有注册 `grant_types` 显式声明 `refresh_token` 的客户端才允许获得
   * Refresh Token**——CIMD 文档的缺省是 `["authorization_code"]`，不能因为
   * 授权码流程成功就顺手签一枚续期凭据。
   *
   * 缺省 `true` 只服务**不涉及客户端注册语义的内部 / 测试调用**；生产唯一
   * 调用点（`exchangeAuthorizationCode`）**必须**按客户端当前 `grant_types`
   * 显式传入，且响应与数据库必须同时有 / 同时无（禁止「响应不返回但库里
   * 已创建」）。
   */
  issueRefreshToken?: boolean;
}

export interface CreatedMcpSession {
  /** = JWT `sid`，跨刷新不变。 */
  sessionId: string;
  userId: string;
  grantId: string;
  clientId: string;
  resource: string;
  issuedScope: string[];
  absoluteExpiresAt: Date;
  /**
   * 明文 Refresh Token，**只在这里出现一次**；`issueRefreshToken` 为 false 时
   * 为 `undefined`（既不创建行，也不出现在响应里）。
   */
  refreshToken?: string;
}

/**
 * 创建 Session 与第一代 Refresh Token（同一事务）。
 *
 * `client_id` 与 `resource` **不接受调用方传入**：它们直接取自 Grant。
 * 这样「Session 的 client/resource 与 Grant 一致」不是一条需要校验的规则，
 * 而是一个不可能被违反的结构事实——少一条能写错的路径。
 *
 * ## 为什么 Grant 必须 `FOR UPDATE`
 *
 * 不加锁时存在这样一条真实路径：
 *
 * ```
 * 事务 A: SELECT grant → revoked_at IS NULL
 * 事务 B: UPDATE grant SET revoked_at = now()
 *         UPDATE mcp_sessions SET revoked_at = now()   ← 此时 A 还没 INSERT
 *         COMMIT
 * 事务 A: INSERT mcp_sessions（关联一条已撤销的 grant，revoked_at IS NULL）
 *         COMMIT
 * ```
 *
 * 结果是「撤销完成之后又长出一条有效 Session」，而它永远等不到那次撤销
 * （撤销事务已经跑完，它扫不到未来才插入的行）。
 *
 * 加锁后只剩两种合法结果，且都由 PostgreSQL 的行锁串行化保证：
 *
 * 1. **A 先拿到锁** → B 的 `UPDATE grant` 阻塞到 A 提交；B 恢复后看到
 *    A 新插入的 Session 并一起撤销（B 的洗会话语句在 grant 锁之后执行）。
 * 2. **B 先拿到锁** → A 的 `SELECT … FOR UPDATE` 阻塞到 B 提交；A 恢复后
 *    重新读到 `revoked_at IS NOT NULL`（READ COMMITTED 下 `FOR UPDATE`
 *    会重读最新版本）并拒绝创建。
 *
 * **锁顺序约定：grant 行永远在 session 行之前。** 撤销路径
 * （`UPDATE mcp_grants` → `revokeMcpSessionsByGrant`）与这里一致，
 * 因此不会出现「A 持 grant 等 session、B 持 session 等 grant」的死锁。
 */
/**
 * Drizzle 事务句柄。
 *
 * 抽出来是为了让「授权码兑换」能在**自己的**事务里复用 Session 创建逻辑：
 * 消费授权码、建 Session、写第一代 Refresh Token 必须是一次提交（C3a）。
 * 用 `Parameters<...>` 而不是手写一份结构：Drizzle 的事务对象类型随版本变化，
 * 手抄一份会在升级时静默漂移。
 */
export type McpOAuthTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * 在调用方的事务里创建 Session 与第一代 Refresh Token。
 *
 * **不写审计、不开事务**：审计必须在提交之后（否则授权已成立、审计失败却
 * 回滚凭据），事务由调用方决定边界（授权码兑换要求与 `mcp_auth_codes`
 * 的消费同一个事务）。
 *
 * 三条校验与独立调用时完全一致：
 * 1. 用户必须 `active`；
 * 2. Grant 必须属于该用户、未撤销（`FOR UPDATE`，锁序 grant → session）；
 * 3. `issued_scope` 必须是 Grant scope 的子集。
 */
export async function createMcpSessionInTransaction(
  tx: McpOAuthTransaction,
  deps: McpOAuthDeps,
  input: CreateMcpSessionInput,
): Promise<CreatedMcpSession> {
  const issuedScope = [...new Set(input.issuedScope)];
  if (issuedScope.length === 0) {
    throw invalidRequest("at least one scope must be granted");
  }

  const now = readClock(deps);
  const absoluteExpiresAt = new Date(now.getTime() + MCP_SESSION_ABSOLUTE_TTL_MS);
  const issueRefreshToken = input.issueRefreshToken ?? true;
  const refreshExpiresAt = earliest(
    new Date(now.getTime() + MCP_REFRESH_TOKEN_TTL_MS),
    absoluteExpiresAt,
  );
  const rawToken = issueRefreshToken ? generateMcpRefreshToken() : undefined;

  // ---- 1. 用户必须存在且处于 active ----
  const userRows = await tx
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, input.userId))
    .limit(1);
  const user = userRows[0];
  if (!user || user.status !== "active") {
    throw rejectAuthorization("user_inactive");
  }

  // ---- 2. Grant 必须属于该用户、未撤销（**行锁**，见上方长注释）----
  const grantRows = await tx
    .select({
      id: mcpGrants.id,
      userId: mcpGrants.userId,
      clientId: mcpGrants.clientId,
      scopes: mcpGrants.scopes,
      resource: mcpGrants.resource,
      revokedAt: mcpGrants.revokedAt,
    })
    .from(mcpGrants)
    .where(and(eq(mcpGrants.id, input.grantId), eq(mcpGrants.userId, input.userId)))
    .for("update")
    .limit(1);
  const grant = grantRows[0];
  // 「不存在」与「不属于这个用户」返回同一个错误：分开会让 grant_id
  // 变成一条归属探针。
  if (!grant) throw rejectAuthorization("grant_revoked");
  if (grant.revokedAt !== null) throw rejectAuthorization("grant_revoked");

  // ---- 3. 授予的 scope 必须是 Grant 的子集 ----
  const grantScopes = new Set(grant.scopes);
  const extra = issuedScope.filter((scope) => !grantScopes.has(scope));
  if (extra.length > 0) {
    // 不回显 scope 列表：它是授权内容，不该出现在错误里。
    throw invalidRequest("granted scope exceeds the authorization");
  }

  // ---- 4. Session（身份）----
  const sessionRows = await tx
    .insert(mcpSessions)
    .values({
      userId: input.userId,
      grantId: grant.id,
      clientId: grant.clientId,
      issuedScope,
      resource: grant.resource,
      // 显式写入而不是依赖列默认值：绝对期限必须能由注入时钟推出，
      // 否则「跨 90 天」的测试只能靠真实等待。
      createdAt: now,
      absoluteExpiresAt,
      lastUsedAt: now,
      ipHash: input.ipHash ?? "",
      userAgent: input.userAgent ?? "",
    })
    .returning({ id: mcpSessions.id });
  const session = sessionRows[0];
  if (!session) throw new Error("failed to create mcp session");

  // ---- 5. 第一代 Refresh Token（仅当调用方按客户端注册范围要求时）----
  //
  // 不支持 `refresh_token` 的客户端：**不插入任何行**——响应里也就没有
  // `refresh_token` 字段，两者由同一个分支保证（禁止「库里有、响应没有」）。
  if (issueRefreshToken && rawToken !== undefined) {
    await tx.insert(mcpRefreshTokens).values({
      sessionId: session.id,
      tokenHash: mcpRefreshTokenHash(deps.pepper, rawToken),
      generation: 1,
      createdAt: now,
      expiresAt: refreshExpiresAt,
      ipHash: input.ipHash ?? "",
      userAgent: input.userAgent ?? "",
    });
  }

  return {
    sessionId: session.id,
    userId: input.userId,
    grantId: grant.id,
    clientId: grant.clientId,
    resource: grant.resource,
    issuedScope,
    absoluteExpiresAt,
    ...(rawToken === undefined ? {} : { refreshToken: rawToken }),
  };
}

/**
 * Session 创建的审计（事务外）。
 *
 * 单独导出是因为授权码兑换走的是 `createMcpSessionInTransaction()`，它自己
 * 提交之后也要写同一条事件——两处共用一份 detail，才不会出现「同一种事件
 * 两种字段」。
 */
export async function recordMcpSessionCreated(
  deps: McpOAuthDeps,
  created: CreatedMcpSession,
  ipHash: string,
): Promise<void> {
  await auditOrIgnore(deps, {
    eventType: "mcp_session_created",
    userId: created.userId,
    sessionId: created.sessionId,
    ipHash,
    detail: {
      grantId: created.grantId,
      clientId: created.clientId,
      scope: created.issuedScope,
      absoluteExpiresAt: created.absoluteExpiresAt.toISOString(),
    },
  });
}

/**
 * 创建 Session 与第一代 Refresh Token（独立事务）。
 *
 * 行为与 C1 完全一致：事务内写两行，事务外写审计。唯一的变化是事务体被抽到
 * `createMcpSessionInTransaction()`，好让授权码兑换复用同一份规则。
 */
export async function createMcpSession(
  deps: McpOAuthDeps,
  input: CreateMcpSessionInput,
): Promise<CreatedMcpSession> {
  const created = await deps.db.transaction((tx) =>
    createMcpSessionInTransaction(tx, deps, input),
  );

  // 审计在事务外写（与 auth_sessions 的做法一致：撤销/创建已落库，
  // 审计写入失败不该回滚业务事实）。detail 里没有 token、没有明文。
  await recordMcpSessionCreated(deps, created, input.ipHash ?? "");

  return created;
}

// ---------------------------------------------------------------------------
// 轮换
// ---------------------------------------------------------------------------

export interface RotateMcpRefreshTokenInput {
  refreshToken: string;
  /**
   * 请求声称的客户端。
   *
   * 传入时会在**改动任何 Refresh Token 状态之前**校验：它与 Session 的
   * `client_id` 必须一致。不传 = 不做这项校验（旧的内部调用与既有测试）。
   */
  clientId?: string | undefined;
  /** 请求的 `resource`。传入时与 Session 的 `resource` 逐字符比较。 */
  resource?: string | undefined;
  /**
   * 请求的 `scope`（可选，只能**收窄**）。
   *
   * 必须是 `issued_scope ∩ grant.scopes` 的子集。传空数组等价于
   * `invalid_scope`——「刷新但什么都不要」不是一个合法请求。
   */
  requestedScope?: readonly string[] | undefined;
  ipHash?: string | undefined;
  userAgent?: string | undefined;
}

export interface RotatedMcpRefreshToken {
  /** 与旧 token 的 `sid` **完全相同**。 */
  sessionId: string;
  userId: string;
  grantId: string;
  clientId: string;
  resource: string;
  /** 本次授权实际授予的 scope（Session 上的快照）。 */
  issuedScope: string[];
  /**
   * `issuedScope ∩ grant.scopes`。
   *
   * 直接给 1.3.1-C 的 access token 签发用：设计 §9.7 规定 token 的 `scope`
   * 是这个交集，而不是任一单边——只看 grant 会让历史 token 凭空获得新权限，
   * 只看 token 会让被收窄的 scope 在 15 分钟内继续可用。
   */
  effectiveScope: string[];
  absoluteExpiresAt: Date;
  /** 明文下一代 Refresh Token，**只在这里出现一次**。 */
  refreshToken: string;
  generation: number;
}

type RotationOutcome =
  | {
      kind: "rotated";
      sessionId: string;
      userId: string;
      grantId: string;
      clientId: string;
      resource: string;
      issuedScope: string[];
      effectiveScope: string[];
      absoluteExpiresAt: Date;
      refreshToken: string;
      generation: number;
      ipHash: string;
    }
  /** 刚被轮换过（并发重试 / 响应丢失后的立即重试）：拒绝但**不撤**会话。 */
  | { kind: "grace"; userId: string; sessionId: string; sinceConsumedMs: number; ipHash: string }
  /** 宽限外重放：判定为凭据被盗，撤销整条 Session。 */
  | { kind: "reuse"; userId: string; sessionId: string; revokedNow: boolean; ipHash: string }
  | { kind: "rejected"; reason: RejectReason };

/**
 * 客户端 / 资源的绑定判据。
 *
 * 只在调用方显式传入时才校验：不传 = 旧行为（内部调用与既有测试）。
 * 返回 null 表示通过；否则给出拒绝原因。
 */
function bindingRejection(
  session: { clientId: string; resource: string },
  input: { clientId?: string | undefined; resource?: string | undefined },
): "client_mismatch" | "resource_mismatch" | null {
  if (input.clientId !== undefined && session.clientId !== input.clientId) {
    return "client_mismatch";
  }
  if (input.resource !== undefined && session.resource !== input.resource) {
    return "resource_mismatch";
  }
  return null;
}

/**
 * 把请求的 `scope` 收窄到已有授权之内。
 *
 * **逐项严格校验**，不做「过滤掉非法值」：过滤会让一次越权请求看起来像一次
 * 正常的收窄，客户端永远不知道自己的请求被改过。
 *
 * 返回 null 表示越界（或空结果），调用方据此在**写任何状态之前**拒绝。
 */
function narrowScope(
  requested: readonly string[],
  effective: readonly McpScope[],
): McpScope[] | null {
  const allowed = new Set<string>(effective);
  const seen = new Set<string>();
  const out: McpScope[] = [];
  for (const raw of requested) {
    if (!isMcpScope(raw) || !allowed.has(raw)) return null;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  if (out.length === 0) return null;
  return orderMcpScopes(out);
}

/**
 * 用旧 Refresh Token 换下一代。
 *
 * 成功时**旧行保留**（只标 `consumed_at` 与 `replaced_by`）——重放检测依赖
 * 这些历史行；删掉它们等于把「这个 token 已经被用过」这个事实一起删掉。
 */
export async function rotateMcpRefreshToken(
  deps: McpOAuthDeps,
  input: RotateMcpRefreshTokenInput,
): Promise<RotatedMcpRefreshToken> {
  const now = readClock(deps);
  const ipHash = input.ipHash ?? "";
  const oldHash = mcpRefreshTokenHash(deps.pepper, input.refreshToken);

  const outcome: RotationOutcome = await deps.db.transaction(async (tx) => {
    // ---- 1. 先锁 refresh 行（锁序约定：先细后粗）----
    const tokenRows = await tx
      .select({
        id: mcpRefreshTokens.id,
        sessionId: mcpRefreshTokens.sessionId,
        generation: mcpRefreshTokens.generation,
        expiresAt: mcpRefreshTokens.expiresAt,
        consumedAt: mcpRefreshTokens.consumedAt,
      })
      .from(mcpRefreshTokens)
      .where(eq(mcpRefreshTokens.tokenHash, oldHash))
      .for("update")
      .limit(1);
    const old = tokenRows[0];
    if (!old) return { kind: "rejected", reason: "unknown_token" };

    // ---- 2. 已被消费：先判「是否宽限内」，再判会话 ----
    //
    // 顺序是设计 §9.10 明确要求的：重放检测是安全事件，必须早于
    // 「会话已撤销」这个更平淡的理由判定，否则一次真实的盗用会被记成
    // 「会话过期」，安全审计里就永远看不到它。
    if (old.consumedAt !== null) {
      const sinceConsumedMs = now.getTime() - old.consumedAt.getTime();

      // 无论宽限内外都要读 session（拿 userId 做审计），锁序仍是
      // 「先 refresh 后 session」，与正常轮换一致，不会互相死锁。
      const sessionRows = await tx
        .select({
          id: mcpSessions.id,
          userId: mcpSessions.userId,
          clientId: mcpSessions.clientId,
          resource: mcpSessions.resource,
          revokedAt: mcpSessions.revokedAt,
        })
        .from(mcpSessions)
        .where(eq(mcpSessions.id, old.sessionId))
        .for("update")
        .limit(1);
      const session = sessionRows[0];
      if (!session) {
        // FK 是 CASCADE，理论上不会走到这里；真走到了也只当普通拒绝。
        return { kind: "rejected", reason: "session_missing" };
      }

      /**
       * **必须在任何重放处置之前**（C3a）。
       *
       * 否则一个拿着别人的 Refresh Token、但 `client_id` 写错的请求，
       * 就能触发「宽限外重放」把真正客户端的 Session 撤掉——错误客户端
       * 反而拿到了一个破坏性原语。
       */
      const bound = bindingRejection(session, input);
      if (bound) return { kind: "rejected", reason: bound };

      if (sinceConsumedMs <= MCP_REFRESH_REUSE_GRACE_MS) {
        return {
          kind: "grace",
          userId: session.userId,
          sessionId: session.id,
          sinceConsumedMs,
          ipHash,
        };
      }

      let revokedNow = false;
      if (session.revokedAt === null) {
        await tx
          .update(mcpSessions)
          .set({ revokedAt: now, revokedReason: "refresh_reuse" })
          .where(eq(mcpSessions.id, session.id));
        revokedNow = true;
      }
      return {
        kind: "reuse",
        userId: session.userId,
        sessionId: session.id,
        revokedNow,
        ipHash,
      };
    }

    // ---- 3. 这一代自身是否过期 ----
    if (old.expiresAt.getTime() <= now.getTime()) {
      return { kind: "rejected", reason: "token_expired" };
    }

    // ---- 4. 锁 Session，逐条判状态 ----
    const sessionRows = await tx
      .select({
        id: mcpSessions.id,
        userId: mcpSessions.userId,
        grantId: mcpSessions.grantId,
        clientId: mcpSessions.clientId,
        resource: mcpSessions.resource,
        issuedScope: mcpSessions.issuedScope,
        absoluteExpiresAt: mcpSessions.absoluteExpiresAt,
        revokedAt: mcpSessions.revokedAt,
      })
      .from(mcpSessions)
      .where(eq(mcpSessions.id, old.sessionId))
      .for("update")
      .limit(1);
    const session = sessionRows[0];
    if (!session) return { kind: "rejected", reason: "session_missing" };
    // 绑定不成立时连「会话已撤销 / 已过期」都不告诉它：那是别人的状态。
    const bound = bindingRejection(session, input);
    if (bound) return { kind: "rejected", reason: bound };
    if (session.revokedAt !== null) return { kind: "rejected", reason: "session_revoked" };
    if (session.absoluteExpiresAt.getTime() <= now.getTime()) {
      // 过期不写 revoke：它是时间的函数，不是一次事件。写进去会让
      // 「撤销」与「到期」在审计上无法区分。
      return { kind: "rejected", reason: "session_expired" };
    }

    // ---- 5. 账号状态 ----
    const userRows = await tx
      .select({ status: users.status })
      .from(users)
      .where(eq(users.id, session.userId))
      .limit(1);
    const user = userRows[0];
    if (!user || user.status !== "active") {
      return { kind: "rejected", reason: "user_inactive" };
    }

    // ---- 6. Grant 必须仍未撤销 ----
    //
    // 这一条不能只靠「撤销 grant 时会同步撤 session」：那次同步是应用层
    // 事务，与这里的轮换是两个并发过程。轮换自己回查一次，才能在
    // 「grant 已撤、session 还没撤」的窗口里 fail-closed。
    const grantRows = await tx
      .select({ scopes: mcpGrants.scopes, revokedAt: mcpGrants.revokedAt })
      .from(mcpGrants)
      .where(eq(mcpGrants.id, session.grantId))
      .limit(1);
    const grant = grantRows[0];
    if (!grant || grant.revokedAt !== null) {
      return { kind: "rejected", reason: "grant_revoked" };
    }

    // ---- 6.5 本次签发的 scope：必须先算出来，再动任何状态 ----
    //
    // `effective = issued_scope ∩ grant.scopes`（设计 §9.7）。Grant 被收窄后
    // 这里的交集自然变小，历史 Session 不会因为「当初授得多」继续拿着大权限。
    const grantScopes = new Set(grant.scopes);
    const effectiveScope = orderMcpScopes(
      session.issuedScope.filter((scope) => grantScopes.has(scope)),
    );
    if (effectiveScope.length === 0) {
      // 交集为空：签发一个空 scope 的 token 没有意义，更不能为此把旧代
      // Refresh Token 消费掉（那会让客户端彻底失去凭证）。
      return { kind: "rejected", reason: "no_scope" };
    }
    const tokenScope =
      input.requestedScope === undefined
        ? effectiveScope
        : narrowScope(input.requestedScope, effectiveScope);
    if (tokenScope === null) return { kind: "rejected", reason: "invalid_scope" };

    // ---- 7. 下一代 ----
    const rawToken = generateMcpRefreshToken();
    const generation = old.generation + 1;
    // 被 Session 的绝对期限夹住：第 89 天刷新时新 token 只活 1 天，
    // 而不是 30 天——这是「绝对上限不可续命」在这次轮换里的落点。
    const expiresAt = earliest(
      new Date(now.getTime() + MCP_REFRESH_TOKEN_TTL_MS),
      session.absoluteExpiresAt,
    );

    // 先消费旧代，再插新代：反过来会撞上「每个会话至多一条未消费」的
    // 部分唯一索引（那是我们对并发刷新的核心防线）。
    //
    // 新 id 由这里生成，好让 `replaced_by` 与插入在同一步确定下来；
    // 中途任何失败都会整笔回滚，不会留下「已消费但没有下一代」的行。
    const nextId = randomUUID();
    await tx
      .update(mcpRefreshTokens)
      .set({ consumedAt: now, replacedBy: nextId })
      .where(eq(mcpRefreshTokens.id, old.id));

    await tx.insert(mcpRefreshTokens).values({
      id: nextId,
      sessionId: session.id,
      tokenHash: mcpRefreshTokenHash(deps.pepper, rawToken),
      generation,
      createdAt: now,
      expiresAt,
      ipHash,
      userAgent: input.userAgent ?? "",
    });

    // ---- 8. Session 只推 last_used_at ----
    //
    // `created_at` / `absolute_expires_at` / `id` 一律不在这里出现。
    // 它们是不可变身份字段（有静态回归测试盯着这一行）。
    await tx
      .update(mcpSessions)
      .set({ lastUsedAt: now })
      .where(eq(mcpSessions.id, session.id));

    return {
      kind: "rotated",
      sessionId: session.id,
      userId: session.userId,
      grantId: session.grantId,
      clientId: session.clientId,
      resource: session.resource,
      issuedScope: session.issuedScope,
      // 本次**实际签发**的 scope：Grant 收窄后的交集，可能再被请求收窄。
      effectiveScope: tokenScope,
      absoluteExpiresAt: session.absoluteExpiresAt,
      refreshToken: rawToken,
      generation,
      ipHash,
    };
  });

  // ---- 事务已提交，下面只做审计与错误映射 ----
  //
  // 撤销必须**提交之后**才返回失败：如果在事务内抛异常，撤销会被一起回滚，
  // 于是「检测到盗用」变成了一句没有后果的日志。
  if (outcome.kind === "grace") {
    await auditOrIgnore(deps, {
      eventType: "mcp_refresh_grace_reuse",
      sessionId: outcome.sessionId,
      ipHash: outcome.ipHash,
      detail: { sinceConsumedMs: outcome.sinceConsumedMs, graceMs: MCP_REFRESH_REUSE_GRACE_MS },
    });
    throw rejectRefresh("grace_reuse");
  }

  if (outcome.kind === "reuse") {
    await auditOrIgnore(deps, {
      eventType: "mcp_refresh_reuse_detected",
      userId: outcome.userId,
      sessionId: outcome.sessionId,
      ipHash: outcome.ipHash,
      detail: { revokedNow: outcome.revokedNow },
    });
    if (outcome.revokedNow) {
      await auditOrIgnore(deps, {
        eventType: "mcp_session_revoked",
        userId: outcome.userId,
        sessionId: outcome.sessionId,
        ipHash: outcome.ipHash,
        detail: { reason: "refresh_reuse" },
      });
    }
    throw rejectRefresh("reuse_detected");
  }

  if (outcome.kind === "rejected") {
    // 客户端绑定失败是 `invalid_client`（401），scope 越界是 `invalid_scope`
    // （400），其余一律收敛到固定的 `invalid_grant` 文案。三者的区分只对
    // 合法客户端有用（知道该换 client_id 还是该收窄 scope），不构成探针。
    if (outcome.reason === "client_mismatch") {
      throw invalidClient("client does not match this refresh token");
    }
    if (outcome.reason === "invalid_scope") {
      throw invalidScope();
    }
    throw rejectRefresh(outcome.reason);
  }

  await auditOrIgnore(deps, {
    eventType: "mcp_refresh_success",
    userId: outcome.userId,
    sessionId: outcome.sessionId,
    ipHash: outcome.ipHash,
    detail: {
      grantId: outcome.grantId,
      generation: outcome.generation,
      scope: outcome.effectiveScope,
    },
  });

  return {
    sessionId: outcome.sessionId,
    userId: outcome.userId,
    grantId: outcome.grantId,
    clientId: outcome.clientId,
    resource: outcome.resource,
    issuedScope: outcome.issuedScope,
    effectiveScope: outcome.effectiveScope,
    absoluteExpiresAt: outcome.absoluteExpiresAt,
    refreshToken: outcome.refreshToken,
    generation: outcome.generation,
  };
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------

export type McpSessionState = "active" | "revoked" | "expired" | "missing";

/**
 * 判定一条 Session 的状态（惰性判定，不写库）。
 *
 * 只看 Session 自身。`/mcp` 的授权还要叠加 Grant 回查与 scope 交集
 * （设计 §9.7）；把那些塞进来会让这个函数在 1.3.2 里不得不改签名。
 */
export async function getMcpSessionState(
  db: Database,
  sessionId: string,
  now: Date = new Date(),
): Promise<McpSessionState> {
  const rows = await db
    .select({ revokedAt: mcpSessions.revokedAt, absoluteExpiresAt: mcpSessions.absoluteExpiresAt })
    .from(mcpSessions)
    .where(eq(mcpSessions.id, sessionId))
    .limit(1);
  const row = rows[0];
  if (!row) return "missing";
  // 已撤销优先于已过期：两者都成立时，「被人撤销」是更有信息量的那个事实。
  if (row.revokedAt !== null) return "revoked";
  if (row.absoluteExpiresAt.getTime() <= now.getTime()) return "expired";
  return "active";
}

export interface RevokeMcpSessionInput {
  sessionId: string;
  reason: "user_revoke" | "grant_revoked" | "refresh_reuse" | "client_revoke";
  ipHash?: string | undefined;
}

/**
 * 撤销一条 Session。
 *
 * **只打标记，不删行**：删除会让「这个会话曾经存在、在何时被谁撤掉」
 * 永久消失，而撤销正是最需要审计的动作。级联删除留给「删除 Grant」
 * 这类真正的数据清理（见 relations 测试）。
 */
export async function revokeMcpSession(
  deps: McpOAuthDeps,
  input: RevokeMcpSessionInput,
): Promise<{ revoked: boolean }> {
  const now = readClock(deps);
  const rows = await deps.db
    .update(mcpSessions)
    .set({ revokedAt: now, revokedReason: input.reason })
    .where(and(eq(mcpSessions.id, input.sessionId), isNull(mcpSessions.revokedAt)))
    .returning({ id: mcpSessions.id, userId: mcpSessions.userId });

  const row = rows[0];
  if (!row) return { revoked: false };

  await auditOrIgnore(deps, {
    eventType: "mcp_session_revoked",
    userId: row.userId,
    sessionId: row.id,
    ipHash: input.ipHash ?? "",
    detail: { reason: input.reason },
  });
  return { revoked: true };
}

export interface RevokeMcpSessionsByGrantInput {
  grantId: string;
  reason: "user_revoke" | "grant_revoked" | "refresh_reuse" | "client_revoke";
  ipHash?: string | undefined;
}

/**
 * 撤销某条 Grant 下的**全部** Session。
 *
 * 供未来的「Web 撤销授权」使用：它必须与 `mcp_grants.revoked_at` 在**同一个
 * 事务**里执行（设计 §9.6 第 5 条），因此本函数接受 `db` 而不自己开事务——
 * 传进来的可以是 `db`，也可以是一层 `tx`（drizzle 的 `PgTransaction`
 * 结构上兼容 `PostgresJsDatabase`，现有 `recordAuthEvent(tx, …)` 就是这么做）。
 * 单条 UPDATE 本身是原子的，不需要额外包裹。
 */
export async function revokeMcpSessionsByGrant(
  deps: McpOAuthDeps,
  input: RevokeMcpSessionsByGrantInput,
): Promise<{ revokedCount: number }> {
  const now = readClock(deps);
  const rows = await deps.db
    .update(mcpSessions)
    .set({ revokedAt: now, revokedReason: input.reason })
    .where(and(eq(mcpSessions.grantId, input.grantId), isNull(mcpSessions.revokedAt)))
    .returning({ id: mcpSessions.id, userId: mcpSessions.userId });

  if (rows.length === 0) return { revokedCount: 0 };

  // 一条事件而不是每条一个：撤销 grant 是一个动作，`revokedCount` 就是
  // 「影响了几条会话」的答案。逐条写会让一次批量撤销刷满审计表。
  await auditOrIgnore(deps, {
    eventType: "mcp_session_revoked",
    userId: rows[0]?.userId,
    ipHash: input.ipHash ?? "",
    detail: {
      reason: input.reason,
      grantId: input.grantId,
      revokedCount: rows.length,
      scope: "grant",
    },
  });
  return { revokedCount: rows.length };
}

// ---------------------------------------------------------------------------
// client_id 级撤销（mismatch，Phase 1.3.1-C3c-3B-2）
// ---------------------------------------------------------------------------

export interface RevokeMcpGrantsAndSessionsByClientInput {
  clientId: string;
  now: Date;
}

/** 一条**实际被本次撤销**的 Grant 的最小标识（通知在线设备用）。 */
export interface RevokedGrantRef {
  grantId: string;
  userId: string;
}

/**
 * 撤销某 `client_id` 下的**全部未撤销 Grant 与 Session**（`client_id_mismatch`
 * 语义，设计 §5.3）。跨用户、跨 resource；不误伤其它 client；不删除历史行。
 *
 * ## 必须在调用方的事务里执行，且该事务已经先完成版本 CAS
 *
 * 锁顺序固定 **`mcp_oauth_clients → mcp_grants → mcp_sessions`**：调用方
 * （`cimd-registry`）必须先对 `mcp_oauth_clients` 做
 * `WHERE client_id = ? AND metadata_version = ?` 的 CAS，**命中 1 行**才有资格
 * 调用本函数。CAS 0 行时**一个字节都不能写**（设计 §8.5 边界一）。
 *
 * 本函数自己**不开事务**——传进来的可以是 `db`，也可以是一层 `tx`
 * （`McpOAuthTransaction`；drizzle 的 `PgTransaction` 结构上兼容，同
 * `recordAuthEvent(tx, …)` 的既有用法）。三条写入 + 一条聚合审计必须落在
 * **同一事务**：审计失败即整体回滚，不会出现「Session 撤了、Grant 没撤」
 * 或「撤了却没记账」。
 *
 * ## epoch 递增
 *
 * Grant 撤销时 `epoch = epoch + 1`（同一条 UPDATE 内，不先读后写）。这样
 * Desktop 侧以 `(grantId, epoch)` 为键的授权上下文会立即失效，旧 epoch 永不
 * 复用（设计 §5.3 / §5.4）。
 */
export async function revokeMcpGrantsAndSessionsByClient(
  tx: McpOAuthTransaction,
  input: RevokeMcpGrantsAndSessionsByClientInput,
): Promise<{
  revokedGrantCount: number;
  revokedSessionCount: number;
  /**
   * **实际被本次 UPDATE 撤销**的 Grant 标识（Phase 3.1-D）。
   *
   * 来自撤销 UPDATE 的 `RETURNING`——只有 CAS 获胜且行上 `revoked_at IS NULL`
   * 的记录才会出现在这里，调用方据此通知在线设备，**不需要也不允许**在
   * 事务外重新查询去「猜」哪些 Grant 刚刚被撤销。
   */
  revokedGrants: RevokedGrantRef[];
}> {
  const { clientId, now } = input;

  // 1) Grant：撤销 + epoch +1（单条语句，不先读后写）。
  const grants = await tx
    .update(mcpGrants)
    .set({
        revokedAt: now,
        epoch: sql`${mcpGrants.epoch} + 1`,
        // P2-B2B-5.3B：撤销开始不等于完成。先进入 revoking，
        // 等所有在途 Execution Lease 排空后才由 drainGrant 置 revoked。
        status: "revoking"
      })
    .where(and(eq(mcpGrants.clientId, clientId), isNull(mcpGrants.revokedAt)))
    .returning({ id: mcpGrants.id, userId: mcpGrants.userId });

  // 2) Session：只撤销该 client 的、尚未撤销的（顺序永远在 Grant 之后）。
  const sessions = await tx
    .update(mcpSessions)
    .set({ revokedAt: now, revokedReason: "client_id_mismatch" })
    .where(and(eq(mcpSessions.clientId, clientId), isNull(mcpSessions.revokedAt)))
    .returning({ id: mcpSessions.id, userId: mcpSessions.userId });

  // 3) 一条聚合审计，与两条 UPDATE 同事务（审计失败 → 整体回滚）。
  //    不传 `userId`：`recordAuthEvent` 会写成 NULL——这是跨用户的系统动作，
  //    挂到任何单个用户名下都是错误归因（设计 §5.3）。
  //    `absent: false` / `casApplied: true`：与 ABSENT 首次注册路径的零撤销审计
  //    （C3c-3B-2-R1）成对——查询者据这两个字段即可区分「CAS 获胜后的真撤销」
  //    与「无注册行、零撤销的首次 mismatch」。
  await recordAuthEvent(tx, {
    eventType: "mcp_client_id_mismatch",
    detail: {
      clientId,
      reason: "client_id_mismatch",
      absent: false,
      casApplied: true,
      revokedGrantCount: grants.length,
      revokedSessionCount: sessions.length,
    },
  });

  return {
    revokedGrantCount: grants.length,
    revokedSessionCount: sessions.length,
    revokedGrants: grants.map((grant) => ({ grantId: grant.id, userId: grant.userId })),
  };
}

// ---------------------------------------------------------------------------
// 用户级 Grant 撤销（Phase 3.1-A）
//
// 与上面两条路径的分工：
// - `revokeMcpGrantsAndSessionsByClient`：**跨用户**的系统动作（CIMD
//   mismatch），由 client 维度触发；
// - `revokeMcpSessionsByGrant`：只撤 Session 不动 Grant 的半成品（审计
//   报告 §1 已确认它没有生产调用点）；
// - 本函数：**单个用户**撤销**自己名下**的一条 Grant——「Web 撤销授权」
//   的业务事务本体。Grant 与全部关联 Session 在**同一个事务**里失效，
//   这是设计 §9.6 第 5 条的验收本体。
// ---------------------------------------------------------------------------

export interface RevokeMcpGrantInput {
  grantId: string;
  /**
   * 撤销发起者的用户 id。**只能来自已验证的身份**（JWT claims），调用方
   * 绝不能把它从请求体透传——否则归属校验形同虚设。
   */
  userId: string;
  /**
   * 撤销原因（进审计 detail，如 `user_revoke`）。**不**写入
   * `mcp_sessions.revoked_reason`：Session 死掉的直接原因是「它的 Grant
   * 被撤销了」，那才是排障者在这列里要找的答案；用户的动作动机只在
   * Grant 级审计里记一次。
   */
  reason: string;
  ipHash?: string | undefined;
}

export type RevokeMcpGrantOutcome =
  | {
      ok: true;
      kind: "revoked";
      grantId: string;
      userId: string;
      clientId: string;
      /** 撤销后的新 epoch（旧值 + 1）。 */
      epoch: number;
      revokedAt: Date;
      revokedSessionCount: number;
    }
  | {
      ok: true;
      kind: "already_revoked";
      grantId: string;
      epoch: number;
      revokedAt: Date;
    }
  | { ok: false; kind: "not_found" };

/**
 * 用户撤销自己名下的一条 Grant，并**在同一事务**里撤销它的全部 Session。
 *
 * ## 为什么自己开事务，而不像 `revokeMcpSessionsByGrant` 那样接受外部 tx
 *
 * 这是用户动作的**顶层业务边界**：不存在「外层还有一个更大的事务」。
 * 自己开事务让归属校验、epoch 递增、Session 撤销、聚合审计四件事的原子性
 * 由函数自己保证——调用方（路由层）没有机会把它们拆到两个提交里。
 *
 * ## 归属与并发
 *
 * `SELECT … WHERE id = ? AND user_id = ? FOR UPDATE`（同
 * `createMcpSessionInTransaction` 的锁序：grant 行永远先于 session 行）：
 *
 * - **不存在**与**不属于这个用户**返回同一个 `not_found`——分开会让
 *   grant_id 变成一条归属探针（与设备路由 `404` 的取向一致）。
 * - 两个并发撤销被 grant 行锁串行化：READ COMMITTED 下后到者解除阻塞时
 *   重读行，看到 `revoked_at IS NOT NULL` → 返回 `already_revoked`，
 *   **零写入、零审计**。状态转换只发生一次，epoch 只 +1。
 *
 * ## epoch 原子递增
 *
 * `epoch = epoch + 1` 写在同一条 UPDATE 里（与
 * `revokeMcpGrantsAndSessionsByClient` 相同的纪律），禁止先 SELECT 再由
 * 应用层算好写回——那样两个并发读会算出同一个新值。
 *
 * ## 审计策略：与业务同事务，失败即回滚
 *
 * 采用 `revokeMcpGrantsAndSessionsByClient` 的**阻断式**策略，而不是
 * `revokeMcpSessionsByGrant` 的 `auditOrIgnore`：撤销是安全关键的用户决策，
 * 「撤了却没记账」会让审计无法回答「这条授权是谁在何时撤掉的」。审计失败
 * → 事务整体回滚 → Grant 与 Session 都保持原状——注释、实现、行为三者
 * 一致，不存在「声称回滚、实际吞掉」的缝隙。
 *
 * 审计内容只有 grantId / clientId / reason / 计数 / ip hash——**绝不**记录
 * 任何 token、code 或凭据（同 `db/audit.ts` 的纪律）。
 */
export async function revokeMcpGrantAndSessions(
  deps: McpOAuthDeps,
  input: RevokeMcpGrantInput,
): Promise<RevokeMcpGrantOutcome> {
  const now = readClock(deps);

  return deps.db.transaction(async (tx): Promise<RevokeMcpGrantOutcome> => {
    // 1) 归属校验 + 行锁（带归属条件的 FOR UPDATE）。
    const grantRows = await tx
      .select({
        id: mcpGrants.id,
        userId: mcpGrants.userId,
        clientId: mcpGrants.clientId,
        revokedAt: mcpGrants.revokedAt,
        epoch: mcpGrants.epoch,
      })
      .from(mcpGrants)
      .where(and(eq(mcpGrants.id, input.grantId), eq(mcpGrants.userId, input.userId)))
      .for("update")
      .limit(1);
    const grant = grantRows[0];
    if (!grant) return { ok: false, kind: "not_found" };

    // 2) 幂等：已撤销 → 不重复递增 epoch、不重复撤 Session、不重复审计。
    if (grant.revokedAt !== null) {
      return { ok: true, kind: "already_revoked", grantId: grant.id, epoch: grant.epoch, revokedAt: grant.revokedAt };
    }

    // 3) Grant：撤销 + epoch 原子 +1（单条 UPDATE，不先读后写）。
    const updated = await tx
      .update(mcpGrants)
      .set({
        revokedAt: now,
        epoch: sql`${mcpGrants.epoch} + 1`,
        status: "revoking"
      })
      .where(and(eq(mcpGrants.id, grant.id), isNull(mcpGrants.revokedAt)))
      .returning({ epoch: mcpGrants.epoch, revokedAt: mcpGrants.revokedAt });
    const grantRow = updated[0];
    if (!grantRow || grantRow.revokedAt === null) {
      // 锁在手里时这个分支不可达（revoked_at 不可能被并发改写）；
      // 保留它是因为「returning 之后仍然判空」让类型系统替我们守住
      // 「epoch / revokedAt 一定有值」这条假设。
      throw new Error("grant revoke update returned no row");
    }

    // 4) Session：同一事务里撤掉全部未撤销的（锁序 grant → session）。
    const sessions = await tx
      .update(mcpSessions)
      .set({ revokedAt: now, revokedReason: "grant_revoked" })
      .where(and(eq(mcpSessions.grantId, grant.id), isNull(mcpSessions.revokedAt)))
      .returning({ id: mcpSessions.id });

    // 5) 聚合审计：**与业务同事务**（见函数注释——失败即整体回滚）。
    await recordAuthEvent(tx, {
      eventType: "mcp_grant_revoked",
      userId: grant.userId,
      ipHash: input.ipHash ?? "",
      detail: {
        grantId: grant.id,
        clientId: grant.clientId,
        reason: input.reason,
        revokedSessionCount: sessions.length,
        epoch: grantRow.epoch,
      },
    });

    return {
      ok: true,
      kind: "revoked",
      grantId: grant.id,
      userId: grant.userId,
      clientId: grant.clientId,
      epoch: grantRow.epoch,
      revokedAt: grantRow.revokedAt,
      revokedSessionCount: sessions.length,
    };
  });
}
