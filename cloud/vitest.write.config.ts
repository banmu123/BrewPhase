import { defineConfig } from "vitest/config";

/**
 * P2-B2B-3：纯逻辑测试配置（不经 global-setup 的 PostgreSQL 依赖）。
 *
 * 本配置只用于 feature gate / tool registry / consent 文案 / Result 包装
 * 这些**不需要数据库**的单元测试。需要 DB 的 OAuth/Grant/WSS 集成测试
 * 仍走默认 vitest.config.ts，并在 Staging BLOCKED 时如实标记 NOT RUN。
 */
export default defineConfig({
  test: {
    include: ["tests/mcp-http/write-*.test.ts", "tests/mcp-oauth/write-consent.test.ts"],
    environment: "node",
    fileParallelism: false,
  },
});
