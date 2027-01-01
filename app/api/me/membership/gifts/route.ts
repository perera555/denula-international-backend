import { NextRequest, NextResponse } from "next/server";
import { EntityType } from "@/app/generated/prisma/enums";
import { getCustomerForUser } from "@/lib/customers";
import { ensureMembership, requestGift } from "@/lib/membership";
import { GiftRequestSchema } from "@/types/dto/membership";
import { requireUser } from "@/utils/authentication";
import { ApiError, handleError } from "@/utils/handleError";
import { audit } from "@/utils/audit";

// My account: ask for a free gift the member has reached: { level: 7500 }
export async function POST(request: NextRequest) {
  const auth = await requireUser(request);
  if (auth.error) {
    return auth.error;
  }

  try {
    const { level } = GiftRequestSchema.parse(await request.json());
    const customer = await getCustomerForUser(auth.user.id);
    if (customer == null) {
      throw new ApiError(400, "Only customer accounts have a member card.");
    }
    const card = await ensureMembership(customer.id);
    await requestGift(card.id, level);
    await audit({
      userId: auth.user.id,
      action: "membership.gift_requested",
      entityType: EntityType.MEMBERSHIP,
      entityId: card.id,
      details: { level },
    });
    return NextResponse.json({ message: "Gift requested. Show your member card at our office to collect it." }, { status: 201 });
  } catch (error) {
    return handleError(error);
  }
}
