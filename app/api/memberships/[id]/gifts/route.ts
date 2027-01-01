import { NextRequest, NextResponse } from "next/server";
import { EntityType } from "@/app/generated/prisma/enums";
import { PRIVILEGES } from "@/lib/privileges";
import { giveGift } from "@/lib/membership";
import { GiftGiveRequestSchema } from "@/types/dto/membership";
import { requirePrivilege } from "@/utils/authentication";
import { handleError } from "@/utils/handleError";
import { audit } from "@/utils/audit";
import { IdContext } from "@/utils/params";

// Staff hand over a free gift: { level: 7500, gift: "Tea gift box" }
export async function POST(request: NextRequest, { params }: IdContext) {
  const { id } = await params;
  const auth = await requirePrivilege(request, PRIVILEGES.CUSTOMERS_EDIT);
  if (auth.error) {
    return auth.error;
  }

  try {
    const { level, gift } = GiftGiveRequestSchema.parse(await request.json());
    await giveGift(id, level, gift, auth.user.id);
    await audit({
      userId: auth.user.id,
      action: "membership.gift_given",
      entityType: EntityType.MEMBERSHIP,
      entityId: id,
      details: { level, gift },
    });
    return NextResponse.json({ message: "Gift recorded" }, { status: 201 });
  } catch (error) {
    return handleError(error);
  }
}
