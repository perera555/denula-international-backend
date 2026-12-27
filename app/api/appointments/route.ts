import prisma from "@/lib/prisma";
import { after, NextRequest, NextResponse } from "next/server";
import { EntityType } from "@/app/generated/prisma/enums";
import { PRIVILEGES } from "@/lib/privileges";
import {
  adminAppointmentUrl,
  appointmentListWhere,
  assertSlotAvailable,
  claimSlot,
  formatAppointmentTime,
  MODE_LABELS,
  slotEnd,
  syncAppointmentCalendar,
} from "@/lib/appointments";
import { findOrCreateCustomer } from "@/lib/customers";
import { notifyCustomer } from "@/lib/notifications";
import { customerContact, smsOffice } from "@/lib/officeAlerts";
import { customerSummaryFields, staffNameFields } from "@/lib/selects";
import { AppointmentCreateRequestSchema } from "@/types/dto/appointment";
import { getUser, requirePrivilege } from "@/utils/authentication";
import { ApiError, handleError } from "@/utils/handleError";
import { divisionReference } from "@/utils/reference";
import { rateLimit, visitorIp } from "@/lib/rateLimit";
import { searchParam } from "@/utils/params";
import getPageInfo, { buildPagination } from "@/utils/pageInfoRetrivel";

// Public: any visitor can request an appointment, signed in or not.
// It starts as REQUESTED; staff confirm it, which adds it to Google Calendar.
export async function POST(request: NextRequest) {
  try {
    const body = AppointmentCreateRequestSchema.parse(await request.json());

    // honeypot field is hidden on the form - only bots fill it in
    if (body.website) {
      return NextResponse.json(
        { message: "Appointment requested" },
        { status: 201 },
      );
    }

    const signedInUser = await getUser(request);
    await rateLimit(
      "booking",
      [
        { who: signedInUser?.id ?? body.email, limit: 8 },
        { who: visitorIp(request), limit: 60 },
      ],
      60 * 60,
    );

    await assertSlotAvailable(body.startAt, body.division);
    const endAt = slotEnd(body.startAt);

    const appointment = await prisma.$transaction(async (tx) => {
      await claimSlot(tx, body.division, body.startAt, endAt);

      const customer = await findOrCreateCustomer(
        {
          email: body.email,
          firstName: body.firstName,
          lastName: body.lastName,
          companyName: body.companyName,
          phone: body.phone,
          country: body.country,
          userId: signedInUser?.id,
        },
        tx,
      );

      if (body.enquiryId) {
        const enquiry = await tx.enquiry.findFirst({
          where: { id: body.enquiryId, customerId: customer.id },
        });
        if (enquiry == null) {
          throw new ApiError(400, "enquiryId: enquiry not found");
        }
      }

      return tx.appointment.create({
        data: {
          reference: await divisionReference(body.division, "APT", tx),
          division: body.division,
          serviceType: body.serviceType,
          subject: body.subject,
          message: body.message,
          mode: body.mode,
          startAt: body.startAt,
          endAt: endAt,
          customerId: customer.id,
          enquiryId: body.enquiryId,
        },
        include: { customer: true },
      });
    });

    const sent = await notifyCustomer({
      customer: appointment.customer,
      subject: `Appointment request ${appointment.reference} received`,
      body: `Dear ${appointment.customer.firstName},\n\nThank you for booking with Denula International. We received your appointment request about "${appointment.subject}".\n\nWhen: ${formatAppointmentTime(appointment.startAt)}\nType: ${MODE_LABELS[appointment.mode]}\n\nYour reference is ${appointment.reference}. We will email you again as soon as a member of our team confirms the time.`,
      entityType: EntityType.APPOINTMENT,
      entityId: appointment.id,
    });

    // Office alerts after the customer has their answer: a yellow "To confirm"
    // event in the office Google Calendar and an SMS to the office phone
    after(async () => {
      await syncAppointmentCalendar(appointment.id);
      await smsOffice(
        `Denula: New appointment ${appointment.reference}, ${formatAppointmentTime(appointment.startAt)} (${MODE_LABELS[appointment.mode]}). ` +
          `${customerContact(appointment.customer)}. ` +
          `Confirm: ${adminAppointmentUrl(appointment.reference)}`,
        EntityType.APPOINTMENT,
        appointment.id,
      );
    });

    return NextResponse.json(
      {
        message: "Appointment requested",
        reference: appointment.reference,
        data: {
          id: appointment.id,
          reference: appointment.reference,
          startAt: appointment.startAt,
          endAt: appointment.endAt,
          status: appointment.status,
          emailSent: sent.email, // accepted by the email provider
        },
      },
      { status: 201 },
    );
  } catch (error) {
    return handleError(error);
  }
}

// Staff list (filters: see appointmentListWhere in lib/appointments.ts)
export async function GET(request: NextRequest) {
  const auth = await requirePrivilege(request, PRIVILEGES.APPOINTMENTS_READ);
  if (auth.error) {
    return auth.error;
  }

  try {
    const params = getPageInfo(request);
    const upcoming = searchParam(request, "upcoming") == "true";
    const where = appointmentListWhere(request, auth.user);

    const [appointments, totalCount] = await Promise.all([
      prisma.appointment.findMany({
        where: where,
        skip: params.skip,
        take: params.take,
        // upcoming lists read best soonest-first
        orderBy: { startAt: upcoming ? "asc" : "desc" },
        include: {
          customer: { select: customerSummaryFields },
          assignedTo: { select: staffNameFields },
        },
      }),
      prisma.appointment.count({ where: where }),
    ]);

    return NextResponse.json({
      message: "Appointments fetched successfully",
      data: appointments,
      pagination: buildPagination(params, totalCount),
    });
  } catch (error) {
    return handleError(error);
  }
}
