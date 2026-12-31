-- R14a (amalit-registry#21, Victor's FIT item 2, Bo and Riana's answer): a held receipt under an older `verify_only` key or under the new key is
-- noted too, so a forged receipt for the same name never looks uncontested in R14b. Each held note records whether its receipt was under the
-- EXPOSED key (the run's `old_kid`): only those can ever be issued anew. The flag is part of the note's identity, so a real receipt under an
-- older key and a forged one under the exposed key for the same name and id are two notes.
ALTER TABLE "reissue_notes" ADD COLUMN "exposed" BOOLEAN NOT NULL DEFAULT false;
-- Only a held note can be exposed.
ALTER TABLE "reissue_notes" ADD CONSTRAINT "chk_reissue_notes_exposed_held" CHECK (NOT "exposed" OR "kind" = 'held');
DROP INDEX "reissue_notes_unique";
CREATE UNIQUE INDEX "reissue_notes_unique" ON "reissue_notes" ("name", "server_id", "kind", COALESCE("id_digest", ''::bytea), "exposed");
