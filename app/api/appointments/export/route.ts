import prisma from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { APPOINTMENT_HOURS, appointmentListWhere, MODE_LABELS } from "@/lib/appointments";
import { PRIVILEGES } from "@/lib/privileges";
import { requirePrivilege } from "@/utils/authentication";
import { handleError } from "@/utils/handleError";
import { audit } from "@/utils/audit";

const MAX_ROWS = 5000;

// One CSV cell. Text starting with = + - @ would run as a formula in Excel.
function cell(value: string | null | undefined) {
  const text = value ?? "";
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

const localTime = (date: Date) =>
  date.toLocaleString("sv-SE", { timeZone: APPOINTMENT_HOURS.timeZone }).slice(0, 16);

// Staff: the filtered list as a CSV file (same filters as GET /api/appointments)
export async function GET(request: NextRequest) {
  const auth = await requirePrivilege(request, PRIVILEGES.APPOINTMENTS_READ);
  if (auth.error) {
    return auth.error;
  }

  try {
    const rows = await prisma.appointment.findMany({
      where: appointmentListWhere(request, auth.user),
      orderBy: { startAt: "asc" },
      take: MAX_ROWS,
      include: { customer: true, assignedTo: { select: { firstName: true, lastName: true } } },
    });
    await audit({
      userId: auth.user.id,
      action: "appointment.exported",
      entityType: "APPOINTMENT",
      details: { rows: rows.length, filters: request.nextUrl.search },
    });

    const lines = [
      ["Reference", "Status", "Start (Sri Lanka)", "End (Sri Lanka)", "Division", "Type", "Subject", "Customer", "Email", "Phone", "Staff", "Calendar", "Reason"],
      ...rows.map((a) => [
        a.reference,
        a.status,
        localTime(a.startAt),
        localTime(a.endAt),
        a.division,
        MODE_LABELS[a.mode],
        a.subject,
        [a.customer.firstName, a.customer.lastName].filter(Boolean).join(" "),
        a.customer.email,
        a.customer.phone,
        a.assignedTo ? `${a.assignedTo.firstName} ${a.assignedTo.lastName}` : null,
        a.calendarError ? `Failed: ${a.calendarError}` : a.googleEventId ? "In calendar" : "Not in calendar",
        a.cancelReason,
      ]),
    ];
    const csv = lines.map((line) => line.map(cell).join(",")).join("\r\n");
    return new NextResponse(`\uFEFF${csv}`, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="denula-appointments.csv"`,
        "cache-control": "no-store",
      },
    });
  } catch (error) {
    return handleError(error);
  }
}
