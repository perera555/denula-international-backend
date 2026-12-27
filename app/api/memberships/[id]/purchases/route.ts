import { NextRequest, NextResponse } from "next/server";
import { EntityType } from "@/app/generated/prisma/enums";
import { PRIVILEGES } from "@/lib/privileges";
import { recordPurchase } from "@/lib/membership";
import { PurchaseRecordRequestSchema } from "@/types/dto/membership";
import { requirePrivilege } from "@/utils/authentication";
import { handleError } from "@/utils/handleError";
import { audit } from "@/utils/audit";
import { IdContext } from "@/utils/params";

// Staff add the points for an office purchase (air ticket, tour, tea ...):
// { amount: 85000, currency: "LKR", billNumber: "B-1024", note: "Air ticket" }
export async function POST(request: NextRequest, { params }: IdContext) {
  const { id } = await params;
  const auth = await requirePrivilege(request, PRIVILEGES.CUSTOMERS_EDIT);
  if (auth.error) {
    return auth.error;
  }

  try {
    const body = PurchaseRecordRequestSchema.parse(await request.json());
    const result = await recordPurchase(id, body, auth.user.id);
    await audit({
      userId: auth.user.id,
      action: "membership.purchase_recorded",
      entityType: EntityType.MEMBERSHIP,
      entityId: id,
      details: { ...body, points: result.transaction.points, balance: result.membership.pointsBalance },
    });
    return NextResponse.json(
      { message: `${result.transaction.points.toLocaleString("en")} points added`, data: result },
      { status: 201 },
    );
  } catch (error) {
    return handleError(error);
  }
}
