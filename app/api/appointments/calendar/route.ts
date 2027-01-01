import prisma from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { needsCalendarSync, retryCalendarSyncs } from "@/lib/appointments";
import { checkCalendar, isCalendarEnabled } from "@/lib/googleCalendar";
import { PRIVILEGES } from "@/lib/privileges";
import { audit } from "@/utils/audit";
import { divisionWhere, requirePrivilege } from "@/utils/authentication";
import { ApiError, handleError } from "@/utils/handleError";

// Staff: is Google Calendar connected, and how many appointments wait for a sync?
export async function GET(request: NextRequest) {
  const auth = await requirePrivilege(request, PRIVILEGES.APPOINTMENTS_READ);
  if (auth.error) {
    return auth.error;
  }
  try {
    const enabled = isCalendarEnabled();
    const [error, waiting] = await Promise.all([
      enabled
        ? checkCalendar().then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)))
        : null,
      prisma.appointment.count({ where: { AND: [needsCalendarSync(), divisionWhere(auth.user)] } }),
    ]);
    return NextResponse.json({
      message: "Calendar status",
      data: { enabled, connected: enabled && error == null, error, waiting },
    });
  } catch (error) {
    return handleError(error);
  }
}

// Staff: retry every failed or missing sync (20 at a time)
export async function POST(request: NextRequest) {
  const auth = await requirePrivilege(request, PRIVILEGES.APPOINTMENTS_EDIT);
  if (auth.error) {
    return auth.error;
  }
  try {
    if (!isCalendarEnabled()) {
      throw new ApiError(400, "Google Calendar is not set up. Add the GOOGLE_* settings to the backend.");
    }
    const result = await retryCalendarSyncs(divisionWhere(auth.user));
    await audit({
      userId: auth.user.id,
      action: "appointment.calendar_retry",
      entityType: "APPOINTMENT",
      details: result,
    });
    return NextResponse.json({ message: `${result.synced} synced, ${result.failed} failed`, data: result });
  } catch (error) {
    return handleError(error);
  }
}
