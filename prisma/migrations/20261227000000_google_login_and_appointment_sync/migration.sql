-- Google account linking, calendar retry / reminder tracking, rate limits.
-- Only adds things: no existing row or column is changed or removed.
ALTER TYPE "AppointmentStatus" ADD VALUE IF NOT EXISTS 'REJECTED';

ALTER TABLE "User" ADD COLUMN "googleId" TEXT,
ADD COLUMN "googleLinkedAt" TIMESTAMP(3),
ADD COLUMN "sessionsValidFrom" TIMESTAMP(3);

ALTER TABLE "Appointment" ADD COLUMN "calendarAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "reminderSentAt" TIMESTAMP(3);

CREATE TABLE "RateLimit" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RateLimit_pkey" PRIMARY KEY ("key")
);

CREATE UNIQUE INDEX "User_googleId_key" ON "User"("googleId");
CREATE INDEX "RateLimit_expiresAt_idx" ON "RateLimit"("expiresAt");
