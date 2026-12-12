-- P2-B2B-5.3B：在线执行 Lease + Grant 撤销状态机。
-- 撤销「提交」不再等于「完成」：active → revoking → revoked。
ALTER TABLE "mcp_grants" ADD COLUMN IF NOT EXISTS "status" text;
UPDATE "mcp_grants" SET "status" = 'revoked' WHERE "revoked_at" IS NOT NULL AND "status" IS NULL;
UPDATE "mcp_grants" SET "status" = 'active' WHERE "status" IS NULL;
ALTER TABLE "mcp_grants" ALTER COLUMN "status" SET DEFAULT 'active';
ALTER TABLE "mcp_grants" ALTER COLUMN "status" SET NOT NULL;
DO $$ BEGIN
  ALTER TABLE "mcp_grants" ADD CONSTRAINT "mcp_grants_status_check"
    CHECK ("status" in ('active','revoking','revoked'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS "mcp_execution_leases" (
  "lease_id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "grant_id" uuid NOT NULL REFERENCES "mcp_grants"("id") ON DELETE CASCADE,
  "client_id" text NOT NULL,
  "device_id" uuid NOT NULL REFERENCES "mcp_devices"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "proposal_id" text NOT NULL,
  "tool_name" text NOT NULL,
  "params_digest" text NOT NULL,
  "grant_epoch" integer NOT NULL,
  "status" text NOT NULL DEFAULT 'issued',
  "issued_at_ms" bigint NOT NULL,
  "expires_at_ms" bigint NOT NULL,
  "completed_at_ms" bigint,
  "result" text,
  "created_at" timestamptz NOT NULL DEFAULT now()
);
-- 同一 Proposal 同时至多一条可执行 Lease；终态行不占键。
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_leases_proposal_active_uq"
  ON "mcp_execution_leases" ("proposal_id") WHERE "status" = 'issued';
CREATE INDEX IF NOT EXISTS "mcp_leases_grant_status_idx"
  ON "mcp_execution_leases" ("grant_id", "status");
DO $$ BEGIN
  ALTER TABLE "mcp_execution_leases" ADD CONSTRAINT "mcp_leases_status_check"
    CHECK ("status" in ('issued','completed','aborted','expired'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
