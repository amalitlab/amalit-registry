-- R15 (amalit-registry#23): the tables of a rehome, the emergency procedure that gives a person a new holder server when theirs is revoked
-- or gone. Additive: tables the previous image does not know are never read by it, so the previous image works against this migration (it
-- only never sees a run). The tables are a Choice of the issue (the plan says what is noted, not where). They hold rows ONLY while a run is
-- open: `rehome-close` empties both.

-- One run at a time, for one revoked server X. A partial unique index on a constant allows one row.
CREATE TABLE "rehome_runs" (
    "id" SERIAL NOT NULL,
    "server_id" TEXT NOT NULL,
    "opened_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT "rehome_runs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "rehome_runs_single" ON "rehome_runs" ((true));

-- A note: a name beside the joined server B that presented it. The planned exception to U1 (docs/PROMISE.md, "Two rare emergency
-- procedures"). No identity id, no digest, no receipt, no timestamp, no foreign key to `handles` or `identities`. DEVIATION from the issue's
-- sketch: no serial `id` column. The primary key is the pair (name, server): a bare `id` beside `name` is exactly what the U1 schema test
-- (rule 3) refuses, and a serial would show, by row order, the order in which a server presented its names (as R14a's random ids avoid).
CREATE TABLE "rehome_notes" (
    "name" TEXT NOT NULL,
    "server_id" TEXT NOT NULL,
    "verdict" TEXT NOT NULL DEFAULT 'noted',

    CONSTRAINT "rehome_notes_pkey" PRIMARY KEY ("name", "server_id"),
    CONSTRAINT "chk_rehome_notes_verdict" CHECK ("verdict" IN ('noted', 'review', 'approved', 'refused'))
);
CREATE INDEX "rehome_notes_server_id_idx" ON "rehome_notes"("server_id");

ALTER TABLE "rehome_runs" ADD CONSTRAINT "rehome_runs_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "servers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "rehome_notes" ADD CONSTRAINT "rehome_notes_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "servers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
