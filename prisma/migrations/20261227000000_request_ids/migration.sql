-- CreateTable
CREATE TABLE "request_ids" (
    "jti" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "request_ids_pkey" PRIMARY KEY ("jti")
);
