-- amalit-registry#152: the one server that may claim `hadronmemory.com` and `amalit.ai` (the platform's own organization lives on it).
-- Additive: a column with a default the previous image never reads, so the previous image works against this migration. Nothing is
-- claimable by anyone until the operator sets it (`server-set --can-claim-platform-roots true`). At most one server holds it: a partial
-- unique index on a constant allows one row.
ALTER TABLE "servers" ADD COLUMN "can_claim_platform_roots" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "servers_one_platform_claimant" ON "servers" ((true)) WHERE "can_claim_platform_roots";
