import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { AppointmentStatus, EntityType } from "@/app/generated/prisma/enums";
import {
  APPOINTMENT_HOURS,
  appointmentPlace,
  formatAppointmentTime,
  localDay,
  MODE_LABELS,
  retryCalendarSyncs,
} from "@/lib/appointments";
import { isCalendarEnabled } from "@/lib/googleCalendar";
import { notifyCustomer } from "@/lib/notifications";
import { handleError } from "@/utils/handleError";

export const maxDuration = 60;

const MAX_AUTOMATIC_ATTEMPTS = 10;
const hash = (text: string) => createHash("sha256").update(text).digest();

// Every morning at 08:00 Sri Lanka time (vercel.json): reminders for today's
// and tomorrow's approved appointments, and another try for failed calendar
// syncs. Vercel sends "Authorization: Bearer <CRON_SECRET>".
export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const given = request.headers.get("authorization") ?? "";
  if (!secret || !timingSafeEqual(hash(given), hash(`Bearer ${secret}`))) {
    return NextResponse.json({ message: "Not allowed" }, { status: 401 });
  }

  try {
    const now = new Date();
    const today = new Date(`${localDay(now)}T00:00:00${APPOINTMENT_HOURS.utcOffset}`);
    const due = await prisma.appointment.findMany({
      where: {
        status: AppointmentStatus.CONFIRMED,
        reminderSentAt: null,
        startAt: { gt: now, lt: new Date(today.getTime() + 2 * 86_400_000) },
      },
      include: { customer: true },
      orderBy: { startAt: "asc" },
      take: 100,
    });

    let reminded = 0;
    for (const appointment of due) {
      // claim it first, so two runs at once never remind twice
      const claimed = await prisma.appointment.updateMany({
        where: { id: appointment.id, reminderSentAt: null, status: AppointmentStatus.CONFIRMED },
        data: { reminderSentAt: now },
      });
      if (claimed.count == 0) {
        continue;
      }
      const sent = await notifyCustomer({
        customer: appointment.customer,
        subject: `Reminder: appointment ${appointment.reference}`,
        body: `Dear ${appointment.customer.firstName},\n\nThis is a reminder of your appointment "${appointment.subject}".\n\nWhen: ${formatAppointmentTime(appointment.startAt)}\nType: ${MODE_LABELS[appointment.mode]}\nWhere: ${appointmentPlace(appointment)}\n\nIf you cannot make it, please move or cancel it in your account on our website.`,
        entityType: EntityType.APPOINTMENT,
        entityId: appointment.id,
      });
      if (sent.email || sent.sms) {
        reminded++;
      } else {
        await prisma.appointment.update({ where: { id: appointment.id }, data: { reminderSentAt: null } });
      }
    }

    const calendar = isCalendarEnabled()
      ? await retryCalendarSyncs({ calendarAttempts: { lt: MAX_AUTOMATIC_ATTEMPTS } })
      : null;
    await prisma.rateLimit.deleteMany({ where: { expiresAt: { lt: now } } });

    return NextResponse.json({ message: "Done", data: { remindersDue: due.length, reminded, calendar } });
  } catch (error) {
    return handleError(error);
  }
}
