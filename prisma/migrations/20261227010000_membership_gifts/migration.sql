-- Free gifts at points levels, and bill numbers for purchases entered by staff.
-- Only adds things: existing cards and points stay exactly as they are.
CREATE TYPE "GiftStatus" AS ENUM ('REQUESTED', 'GIVEN');

ALTER TABLE "PointsTransaction" ADD COLUMN "billNumber" TEXT;
CREATE UNIQUE INDEX "PointsTransaction_billNumber_key" ON "PointsTransaction"("billNumber");

CREATE TABLE "MembershipGift" (
    "id" TEXT NOT NULL,
    "membershipId" TEXT NOT NULL,
    "level" INTEGER NOT NULL,
    "status" "GiftStatus" NOT NULL DEFAULT 'REQUESTED',
    "gift" TEXT,
    "givenAt" TIMESTAMP(3),
    "givenById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MembershipGift_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MembershipGift_membershipId_level_key" ON "MembershipGift"("membershipId", "level");
ALTER TABLE "MembershipGift" ADD CONSTRAINT "MembershipGift_membershipId_fkey" FOREIGN KEY ("membershipId") REFERENCES "Membership"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
