-- P2-B2B-5.3C：Kill Switch 的持久化状态机（ENABLED → DRAINING → DISABLED）。
-- 单行、全局作用域：与 Lease / Grant 同库，因此多进程共享同一状态。
CREATE TABLE IF NOT EXISTS "mcp_remote_write_control" (
  "scope" text PRIMARY KEY,
  "status" text NOT NULL DEFAULT 'enabled',
  "generation" integer NOT NULL DEFAULT 1,
  "activated_at_ms" bigint,
  "drained_at_ms" bigint,
  "reason" text,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "mcp_remote_write_control_status_check"
    CHECK ("status" IN ('enabled','draining','disabled')),
  CONSTRAINT "mcp_remote_write_control_generation_check" CHECK ("generation" >= 1)
);
-- 初始行：全新环境即 ENABLED（真正的启用仍由 env 四条件把关）。
INSERT INTO "mcp_remote_write_control" ("scope") VALUES ('global')
  ON CONFLICT ("scope") DO NOTHING;
