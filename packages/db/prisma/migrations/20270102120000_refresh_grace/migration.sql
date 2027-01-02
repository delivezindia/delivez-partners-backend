-- A refresh whose answer never reached the browser: the replaced token works once more for a minute.
ALTER TABLE "sessions" ADD COLUMN "prevRefreshTokenHash" TEXT,
  ADD COLUMN "rotatedAt" TIMESTAMP(3);

CREATE INDEX "sessions_prevRefreshTokenHash_idx" ON "sessions"("prevRefreshTokenHash");
