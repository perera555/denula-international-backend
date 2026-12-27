import prisma from "@/lib/prisma";
import { Prisma } from "@/app/generated/prisma/client";
import { GiftStatus, MembershipTier, PointsReason } from "@/app/generated/prisma/enums";
import { ApiError } from "@/utils/handleError";
import { Db, nextReference } from "@/utils/reference";

// Membership card and points (see prisma/schema.prisma "Membership & points").
// Every confirmed payment earns points; a refund takes them back.

// How much money earns one point. Currencies not listed: 1 point per 1 unit.
const AMOUNT_PER_POINT: Record<string, number> = {
  LKR: 100, // every Rs. 100 = 1 point
  INR: 80,
};

// The card (tier) follows the points earned in total (lifetimePoints).
// Every payment counts: shop & fertilizer, tickets, tours, events, rentals ...
export const TIERS: { tier: MembershipTier; fromPoints: number }[] = [
  { tier: MembershipTier.BLUE, fromPoints: 0 },
  { tier: MembershipTier.BRONZE, fromPoints: 250 },
  { tier: MembershipTier.SILVER, fromPoints: 1000 },
  { tier: MembershipTier.GOLD, fromPoints: 2500 },
  { tier: MembershipTier.PLATINUM, fromPoints: 5000 },
];

// Free gifts: one for each level the member reaches. Like the tier they follow
// the points earned in total, and a gift does not use up any points.
export const GIFT_LEVELS = [7_500, 10_000, 20_000];

export function giftsFor(card: {
  lifetimePoints: number;
  gifts: { level: number; status: GiftStatus; gift: string | null; givenAt: Date | null }[];
}) {
  return GIFT_LEVELS.map((level) => {
    const row = card.gifts.find((gift) => gift.level == level);
    const reached = card.lifetimePoints >= level;
    return {
      level: level,
      status: row?.status == GiftStatus.GIVEN ? "GIVEN" : !reached ? "LOCKED" : (row?.status ?? "AVAILABLE"),
      pointsNeeded: Math.max(0, level - card.lifetimePoints),
      gift: row?.gift ?? null,
      givenAt: row?.givenAt ?? null,
    };
  });
}

export function tierFor(lifetimePoints: number) {
  let current: MembershipTier = MembershipTier.BLUE;
  for (const level of TIERS) {
    if (lifetimePoints >= level.fromPoints) {
      current = level.tier;
    }
  }
  return current;
}

// The next tier and how many points are still needed (null at the top tier)
export function nextTier(lifetimePoints: number) {
  const next = TIERS.find((level) => level.fromPoints > lifetimePoints);
  return next ? { tier: next.tier, pointsNeeded: next.fromPoints - lifetimePoints } : null;
}

export function pointsFor(amount: Prisma.Decimal | number, currency: string) {
  const perPoint = AMOUNT_PER_POINT[currency.toUpperCase()] ?? 1;
  return Math.max(0, Math.floor(Number(amount) / perPoint));
}

// The customer's card, created the first time it is needed
export async function ensureMembership(customerId: string, db: Db = prisma) {
  const existing = await db.membership.findUnique({ where: { customerId: customerId } });
  if (existing != null) {
    return existing;
  }
  return db.membership.create({
    data: { customerId: customerId, cardNumber: await nextReference("DNM", db) },
  });
}

// Changes to one card wait for each other, so none is lost when two payments
// are confirmed at the same moment.
async function lockCard(db: Db, membershipId: string) {
  await db.$executeRaw`SELECT 1 FROM "Membership" WHERE "id" = ${membershipId} FOR UPDATE`;
}

// Adds (or with a negative number removes) points and keeps the tier in step.
// Only positive changes count towards the tier, so redeeming never lowers it;
// taking points back for a refund (countsForTier) does lower it.
async function changePoints(
  db: Db,
  membershipId: string,
  points: number,
  entry: { reason: PointsReason; note?: string | null; paymentId?: string; refundId?: string; billNumber?: string; createdById?: string },
  countsForTier: boolean,
) {
  await lockCard(db, membershipId);
  const membership = await db.membership.findUniqueOrThrow({ where: { id: membershipId } });
  const lifetimePoints = countsForTier ? Math.max(0, membership.lifetimePoints + points) : membership.lifetimePoints;
  const transaction = await db.pointsTransaction.create({
    data: { membershipId: membershipId, points: points, ...entry },
  });
  const updated = await db.membership.update({
    where: { id: membershipId },
    data: {
      pointsBalance: membership.pointsBalance + points,
      lifetimePoints: lifetimePoints,
      tier: tierFor(lifetimePoints),
    },
  });
  return { transaction, membership: updated };
}

// A payment just became PAID (inside the same transaction, see lib/payments.ts).
// Every customer has a card (Blue to start); one is created here if missing.
export async function awardPurchasePoints(
  tx: Prisma.TransactionClient,
  payment: { id: string; customerId: string; amount: Prisma.Decimal; currency: string; reference: string },
) {
  const points = pointsFor(payment.amount, payment.currency);
  if (points == 0) {
    return;
  }
  const membership = await ensureMembership(payment.customerId, tx);
  if (membership.status != "ACTIVE") {
    return; // card switched off by staff
  }
  const already = await tx.pointsTransaction.findUnique({ where: { paymentId: payment.id } });
  if (already != null) {
    return; // this payment already earned its points
  }
  await changePoints(
    tx,
    membership.id,
    points,
    { reason: PointsReason.PURCHASE, paymentId: payment.id, note: `Payment ${payment.reference}` },
    true,
  );
}

// A refund was made: take back the points that money earned
// (never more than the customer still has)
export async function reversePurchasePoints(
  tx: Prisma.TransactionClient,
  refund: { id: string; amount: Prisma.Decimal | number; currency: string },
  payment: { id: string; customerId: string; amount: Prisma.Decimal; reference: string },
) {
  const earned = await tx.pointsTransaction.findUnique({ where: { paymentId: payment.id } });
  if (earned == null) {
    return; // the payment never earned points (e.g. before the card existed)
  }
  await lockCard(tx, earned.membershipId);
  const membership = await tx.membership.findUniqueOrThrow({ where: { id: earned.membershipId } });
  // the same share of the points as of the money, whatever the rate was then
  const share = Math.floor((earned.points * Number(refund.amount)) / Number(payment.amount));
  const points = Math.min(share, earned.points, membership.pointsBalance);
  if (points <= 0) {
    return;
  }
  await changePoints(
    tx,
    membership.id,
    -points,
    { reason: PointsReason.REFUND, refundId: refund.id, note: `Refund on payment ${payment.reference}` },
    true,
  );
}

// Staff: redeem points (a reward or discount) or adjust them (gift, correction)
export async function staffChangePoints(
  membershipId: string,
  change: { points: number; reason: "REDEMPTION" | "ADJUSTMENT"; note: string },
  staffUserId: string,
) {
  return prisma.$transaction(async (tx) => {
    await lockCard(tx, membershipId);
    const membership = await tx.membership.findUnique({ where: { id: membershipId } });
    if (membership == null) {
      throw new ApiError(404, "Membership not found.");
    }
    const points = change.reason == PointsReason.REDEMPTION ? -Math.abs(change.points) : change.points;
    if (membership.pointsBalance + points < 0) {
      throw new ApiError(400, `Only ${membership.pointsBalance} points are available.`);
    }
    return changePoints(
      tx,
      membershipId,
      points,
      { reason: change.reason, note: change.note, createdById: staffUserId },
      change.reason == PointsReason.ADJUSTMENT && points > 0,
    );
  });
}

// Staff: points for something bought at the office that has no payment in the
// system. Confirmed payments earn their points by themselves (see above).
export async function recordPurchase(
  membershipId: string,
  purchase: { amount: number; currency: string; billNumber: string; note: string },
  staffUserId: string,
) {
  const points = pointsFor(purchase.amount, purchase.currency);
  if (points == 0) {
    throw new ApiError(400, "This amount is too small to earn a point.");
  }
  // a payment of our own system typed in as a bill would count twice
  const payment = await prisma.payment.findFirst({
    where: { reference: { equals: purchase.billNumber, mode: "insensitive" } },
    select: { id: true },
  });
  if (payment != null) {
    throw new ApiError(409, "This is a payment in the system: it earns its points when it is confirmed.");
  }
  return prisma.$transaction(async (tx) => {
    const membership = await tx.membership.findUnique({ where: { id: membershipId } });
    if (membership == null) {
      throw new ApiError(404, "Membership not found.");
    }
    if (membership.status != "ACTIVE") {
      throw new ApiError(400, "This card is switched off.");
    }
    if (await tx.pointsTransaction.findUnique({ where: { billNumber: purchase.billNumber } })) {
      throw new ApiError(409, `Bill ${purchase.billNumber} already earned its points.`);
    }
    return changePoints(
      tx,
      membershipId,
      points,
      {
        reason: PointsReason.PURCHASE,
        billNumber: purchase.billNumber,
        note: `${purchase.note} (bill ${purchase.billNumber}, ${purchase.currency} ${purchase.amount.toFixed(2)})`,
        createdById: staffUserId,
      },
      true,
    );
  });
}

async function assertGiftReached(tx: Prisma.TransactionClient, membershipId: string, level: number) {
  await lockCard(tx, membershipId);
  const card = await tx.membership.findUnique({ where: { id: membershipId }, include: { gifts: true } });
  if (card == null) {
    throw new ApiError(404, "Membership not found.");
  }
  if (card.status != "ACTIVE") {
    throw new ApiError(400, "This card is switched off.");
  }
  const gift = giftsFor(card).find((item) => item.level == level)!;
  if (gift.status == "GIVEN") {
    throw new ApiError(409, "This gift was already given.");
  }
  if (gift.status == "LOCKED") {
    throw new ApiError(400, `${gift.pointsNeeded.toLocaleString("en")} more points are needed for this gift.`);
  }
}

// The customer asks for a gift they have reached
export async function requestGift(membershipId: string, level: number) {
  await prisma.$transaction(async (tx) => {
    await assertGiftReached(tx, membershipId, level);
    await tx.membershipGift.upsert({
      where: { membershipId_level: { membershipId, level } },
      create: { membershipId, level },
      update: {},
    });
  });
}

// Staff hand the gift over (the customer need not have asked first)
export async function giveGift(membershipId: string, level: number, gift: string, staffUserId: string) {
  await prisma.$transaction(async (tx) => {
    await assertGiftReached(tx, membershipId, level);
    const given = { status: GiftStatus.GIVEN, gift, givenAt: new Date(), givenById: staffUserId };
    await tx.membershipGift.upsert({
      where: { membershipId_level: { membershipId, level } },
      create: { membershipId, level, ...given },
      update: given,
    });
  });
}

// What the customer sees on My account > Membership
export function membershipSummary(membership: { tier: MembershipTier; lifetimePoints: number }) {
  return {
    next: nextTier(membership.lifetimePoints),
    tiers: TIERS,
    earning: { perPoint: AMOUNT_PER_POINT, otherCurrencies: 1 },
  };
}
