-- R8b (amalit-registry#14, Ruth's P3): the change token the registry signed for a change, stored beside the feed so that the KMS
-- signs each change once for the whole cluster. A host that takes over the push reads the stored token instead of signing again,
-- and a server far behind the feed costs the KMS nothing on each retry. The row holds nothing the feed row does not: the token is
-- the feed row's (seq, identity id, change) signed. It is written by the push job only, never by `refreshIdentityState`, so a
-- change commits without a call to the KMS under the feed lock.
CREATE TABLE "change_tokens" (
    "seq" BIGINT NOT NULL,
    "token" TEXT NOT NULL,

    CONSTRAINT "change_tokens_pkey" PRIMARY KEY ("seq")
);

ALTER TABLE "change_tokens" ADD CONSTRAINT "change_tokens_seq_fkey" FOREIGN KEY ("seq") REFERENCES "identity_changes"("seq") ON DELETE RESTRICT ON UPDATE CASCADE;
