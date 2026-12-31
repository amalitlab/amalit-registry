-- R14b (amalit-registry#22): the judging, the issuing, the review and the close of a reissue, and the delta "`linked` in the judged phase"
-- (QAIN = narrow). Additive and expand-safe: the previous image (R14a) writes notes of kinds `held`, `gone` and `orphaned` with no verdict
-- and no reasons, which every constraint below still admits, and it never reads the new table or column. It answers the judged phase with
-- `REISSUE_CLOSED`, so a run judged while an R14a host still serves simply waits for that host's restart.

-- A fourth kind, `linked`: a receipt a server stores for an account it RECEIVED by link (not as holder) whose name, id and holder match no
-- held note. The only row `linked` ever writes (Holger: "stores only the mismatches"). Part of the same planned exception to U1 as the
-- other notes, named in docs/PROMISE.md once that page is changed (the delta ships dark until then).
ALTER TABLE "reissue_notes" DROP CONSTRAINT "chk_reissue_notes_kind";
ALTER TABLE "reissue_notes" ADD CONSTRAINT "chk_reissue_notes_kind" CHECK ("kind" IN ('held', 'gone', 'orphaned', 'linked'));
-- A `linked` note carries the receipt's kind and, for a user, the digest of its id, as a `held` note does.
ALTER TABLE "reissue_notes" DROP CONSTRAINT "chk_reissue_notes_held_only";
ALTER TABLE "reissue_notes" ADD CONSTRAINT "chk_reissue_notes_held_only" CHECK (("kind" IN ('held', 'linked')) OR ("receipt_kind" IS NULL AND "id_digest" IS NULL));

-- The verdicts: `clean` and `review` from the judging; `settled` (issue) and `refused` from the operator; `keep` for a linked note.
ALTER TABLE "reissue_notes" ADD CONSTRAINT "chk_reissue_notes_verdict" CHECK ("verdict" IS NULL OR "verdict" IN ('clean', 'review', 'settled', 'refused', 'keep'));
-- Why a note went to review, as fixed words (never a name, an id or a count), for the operator's list. Written by the judging, and for a
-- `linked` note at its insert; empty before the judging (the previous image's inserts take the default).
ALTER TABLE "reissue_notes" ADD COLUMN "reasons" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "reissue_notes" ADD CONSTRAINT "chk_reissue_notes_reasons" CHECK (
  "reasons" <@ ARRAY['two-ids', 'two-servers', 'id-two-names', 'gone-or-orphaned', 'deleted-id', 'linked-mismatch']::TEXT[]
);
-- One `linked` note per name and caller (Ruth: "a mismatch upserts one `linked` row per name and caller"), whatever the digest.
CREATE UNIQUE INDEX "reissue_notes_linked_unique" ON "reissue_notes" ("name", "server_id") WHERE "kind" = 'linked';

-- The servers that said their `linked` answers are complete (Bo's point 5): `reissue-close` refuses while a joined server is missing here,
-- unless the operator accepts it. Emptied by the close with the other reissue tables.
CREATE TABLE "reissue_linked_done" (
    "server_id" TEXT NOT NULL,

    CONSTRAINT "reissue_linked_done_pkey" PRIMARY KEY ("server_id")
);
ALTER TABLE "reissue_linked_done" ADD CONSTRAINT "reissue_linked_done_server_id_fkey" FOREIGN KEY ("server_id") REFERENCES "servers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
