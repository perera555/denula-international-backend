import prisma from "@/lib/prisma";
import { after, NextRequest, NextResponse } from "next/server";
import { AppointmentStatus, EntityType } from "@/app/generated/prisma/enums";
import {
  ACTIVE_STATUSES,
  adminAppointmentUrl,
  assertSlotAvailable,
  claimSlot,
  customerAppointmentView,
  formatAppointmentTime,
  slotEnd,
  syncAppointmentCalendar,
} from "@/lib/appointments";
import { isRecordOwner } from "@/lib/access";
import { notifyCustomer } from "@/lib/notifications";
import { customerContact, smsOffice } from "@/lib/officeAlerts";
import { rateLimit } from "@/lib/rateLimit";
import { AppointmentRescheduleRequestSchema } from "@/types/dto/appointment";
import { requireUser } from "@/utils/authentication";
import { ApiError, handleError, notFound } from "@/utils/handleError";
import { audit } from "@/utils/audit";
import { IdContext } from "@/utils/params";

// The customer moves their own appointment to another free slot. The new time
// has to be approved again (Booking terms: "confirmed only when our staff
// confirm it"). Staff use PUT /api/appointments/{id}.
export async function POST(request: NextRequest, { params }: IdContext) {
  const { id } = await params;
  const auth = await requireUser(request);
  if (auth.error) {
    return auth.error;
  }

  try {
    const { startAt } = AppointmentRescheduleRequestSchema.parse(await request.json());

    const existing = await prisma.appointment.findUnique({
      where: { id: id },
      include: { customer: true },
    });
    if (existing == null || !(await isRecordOwner(auth.user, existing))) {
      return notFound("Appointment");
    }
    await rateLimit("reschedule", [{ who: auth.user.id, limit: 10 }], 60 * 60);

    if (!ACTIVE_STATUSES.includes(existing.status)) {
      throw new ApiError(400, "This appointment can no longer be changed.");
    }
    if (existing.startAt <= new Date()) {
      throw new ApiError(400, "This appointment has already started.");
    }
    if (startAt.getTime() == existing.startAt.getTime()) {
      throw new ApiError(400, "Please choose a different time.");
    }

    const minutes = Math.round((existing.endAt.getTime() - existing.startAt.getTime()) / 60_000);
    const endAt = slotEnd(startAt, minutes);
    await assertSlotAvailable(startAt, existing.division, id, minutes);

    const appointment = await prisma.$transaction(async (tx) => {
      await claimSlot(tx, existing.division, startAt, endAt, id);
      const saved = await tx.appointment.updateMany({
        where: { id: id, status: existing.status, startAt: existing.startAt },
        data: {
          startAt: startAt,
          endAt: endAt,
          status: AppointmentStatus.REQUESTED,
          reminderSentAt: null,
        },
      });
      if (saved.count == 0) {
        throw new ApiError(409, "This appointment was just changed. Please reload and try again.");
      }
      return tx.appointment.findUniqueOrThrow({ where: { id: id } });
    });

    await audit({
      userId: auth.user.id,
      action: "appointment.rescheduled",
      entityType: "APPOINTMENT",
      entityId: id,
      details: { from: existing.startAt.toISOString(), to: startAt.toISOString(), by: "customer" },
    });
    await notifyCustomer({
      customer: existing.customer,
      subject: `Appointment ${existing.reference}: new time requested`,
      body: `Dear ${existing.customer.firstName},\n\nWe received your request to move "${existing.subject}".\n\nOld time: ${formatAppointmentTime(existing.startAt)}\nNew time: ${formatAppointmentTime(startAt)}\n\nOur team will confirm the new time.`,
      entityType: EntityType.APPOINTMENT,
      entityId: id,
    });

    after(async () => {
      await syncAppointmentCalendar(id);
      await smsOffice(
        `Denula: ${existing.reference} moved by the customer to ${formatAppointmentTime(startAt)}. ` +
          `${customerContact(existing.customer)}. Confirm: ${adminAppointmentUrl(existing.reference)}`,
        EntityType.APPOINTMENT,
        id,
      );
    });

    return NextResponse.json({
      message: "New time requested",
      data: customerAppointmentView(appointment),
    });
  } catch (error) {
    return handleError(error);
  }
}
