import { z } from "zod";
import { GIFT_LEVELS } from "@/lib/membership";

// ── Membership cards (admin: Sales > Members) ──
export const MembershipCreateRequestSchema = z.object({
  customerId: z.uuid(),
});

// Staff redeem points (a reward / discount) or adjust them (gift, correction).
// REDEMPTION always takes points away; ADJUSTMENT can add (+) or remove (-).
export const PointsChangeRequestSchema = z.object({
  points: z.number().int().min(-1_000_000).max(1_000_000).refine((points) => points != 0, "Enter a number of points other than 0"),
  reason: z.enum(["REDEMPTION", "ADJUSTMENT"]),
  note: z.string().trim().min(2, "Please say what the points are for").max(300),
});

// Staff: something bought at the office without a payment in the system
export const PurchaseRecordRequestSchema = z.object({
  amount: z.number().positive().max(100_000_000),
  currency: z.string().trim().toUpperCase().length(3).default("LKR"),
  billNumber: z.string().trim().toUpperCase().min(1, "Enter the bill or ticket number").max(60),
  note: z.string().trim().min(2, "Please say what was bought").max(200),
});

const giftLevel = z.number().int().refine((level) => GIFT_LEVELS.includes(level), "There is no gift at this level");
export const GiftRequestSchema = z.object({ level: giftLevel });
export const GiftGiveRequestSchema = z.object({
  level: giftLevel,
  gift: z.string().trim().min(2, "Please say which gift was given").max(200),
});
