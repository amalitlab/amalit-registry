-- R14a (amalit-registry#21): the tables of a reissue, the emergency procedure for an exposed registry signing key. Additive: a table the
-- previous image does not know is never read by it, so the previous image works against this migration (it only never sees a run).
-- The tables are a Choice of the issue (the plan says what is noted, not where). They hold rows ONLY while a run is open: `reissue-close`
-- (R14b) empties all four.

-- One run at a time. `digest_key` is the 256-bit data key ENCRYPTED by the KMS (envelope encryption, Ruth's F4); the plain key is never
-- stored. `phase` `judged` belongs to R14b.
CREATE TABLE "reissue_runs" (
    "id" SERIAL NOT NULL,
    "old_kid" TEXT NOT NULL,
    "new_kid" TEXT NOT NULL,
    "digest_key" BYTEA NOT NULL,
    "phase" TEXT NOT NULL DEFAULT 'presenting',
    "opened_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "reissue_runs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_reissue_runs_phase" CHECK ("phase" IN ('presenting', 'judged'))
);

-- A partial unique index on a constant allows one row: the row exists only while a reissue runs.
CREATE UNIQUE INDEX "reissue_runs_single" ON "reissue_runs" ((true));

-- A note: a name beside the server that holds or reports it. The planned exception to U1 (docs/PROMISE.md, "Two rare emergency procedures").
-- No foreign key to `handles` or `identities`. The id is a random uuid, not a sequence (Riana's P3-4): row order must not show the order
-- in which a server listed its names. No timestamp per note.
CREATE TABLE "reissue_notes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" TEXT NOT NULL,
    "server_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "id_digest" BYTEA,
    "receipt_kind" TEXT,
    "verdict" TEXT,

    CONSTRAINT "reissue_notes_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_reissue_notes_kind" CHECK ("kind" IN ('held', 'gone', 'orphaned')),
    CONSTRAINT "chk_reissue_notes_receipt_kind" CHECK ("receipt_kind" IS NULL OR "receipt_kind" IN ('user', 'org')),
    -- Only a `held` note carries a receipt kind, and only a held note of a user carries a digest.
    CONSTRAINT "chk_reissue_notes_held_only" CHECK (("kind" = 'held') OR ("receipt_kind" IS NULL AND "id_digest" IS NULL)),
    CONSTRAINT "chk_reissue_notes_digest_user" CHECK ("id_digest" IS NULL OR "receipt_kind" = 'user')
);

-- The same note once; the same name with another id is a second row (R14b judges "two ids").
CREATE UNIQUE INDEX "reissue_notes_unique" ON "reissue_notes" ("name", "server_id", "kind", COALESCE("id_digest", ''::bytea));
CREATE INDEX "reissue_notes_server_id_idx" ON "reissue_notes"("server_id");

CREATE TABLE "reissue_done" (
    "server_id" TEXT NOT NULL,

    CONSTRAINT "reissue_done_pkey" PRIMARY KEY ("server_id")
);

-- Which joined servers were told of the open by the one no-op token (the Choice of the issue's delta "the push at the open").
CREATE TABLE "reissue_told" (
    "server_id" TEXT NOT NULL,

    CONSTRAINT "reissue_told_pkey" PRIMARY KEY ("server_id")
);

ALTER TABLE "reissue_notes" ADD CONSTRAINT "reissue_notes_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "servers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reissue_done" ADD CONSTRAINT "reissue_done_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "servers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "reissue_told" ADD CONSTRAINT "reissue_told_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "servers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
