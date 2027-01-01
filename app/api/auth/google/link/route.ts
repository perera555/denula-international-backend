import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { Role, UserStatus } from "@/app/generated/prisma/enums";
import { clearGoogleLinkCookie, PendingGoogleLink, readGoogleLink } from "@/lib/googleLink";
import { UPLOAD_PREFIX } from "@/lib/profilePhoto";
import { rateLimit } from "@/lib/rateLimit";
import { GoogleLinkRequestSchema } from "@/types/dto/user";
import { audit } from "@/utils/audit";
import { createLoginToken, setLoginCookie } from "@/utils/authentication";
import { ApiError, handleError } from "@/utils/handleError";

const EXPIRED = "This Google sign-in has expired. Please press “Continue with Google” again.";

async function linkableUser(pending: PendingGoogleLink | null) {
  if (pending == null) {
    throw new ApiError(401, EXPIRED);
  }
  const user = await prisma.user.findUnique({ where: { id: pending.userId } });
  if (
    user == null ||
    user.role != Role.CUSTOMER ||
    user.status != UserStatus.ACTIVE ||
    (user.googleId != null && user.googleId != pending.googleId)
  ) {
    throw new ApiError(401, EXPIRED);
  }
  return user;
}

// Which account is waiting to be linked (see lib/googleLink.ts)
export async function GET(request: NextRequest) {
  try {
    const pending = await readGoogleLink(request);
    const user = await linkableUser(pending);
    return NextResponse.json({
      message: "Account found",
      data: { email: user.email, canReplacePassword: pending!.authoritative },
    });
  } catch (error) {
    return handleError(error);
  }
}

// { password } links with the account's password;
// { replacePassword: true } takes the account over with Google's proof alone
export async function POST(request: NextRequest) {
  try {
    const body = GoogleLinkRequestSchema.parse(await request.json());
    const pending = await readGoogleLink(request);
    const user = await linkableUser(pending);
    const { googleId, picture, next, authoritative } = pending!;
    await rateLimit("google-link", [{ who: user.id, limit: 10 }]);

    const now = new Date();
    let takeOver = {};
    if ("password" in body) {
      if (!(await bcrypt.compare(body.password, user.password))) {
        throw new ApiError(401, "That password is not correct.");
      }
    } else {
      if (!authoritative) {
        throw new ApiError(403, "Please enter your Denula password, or contact our office for help.");
      }
      takeOver = {
        password: await bcrypt.hash(randomBytes(32).toString("hex"), 12),
        // whole seconds, like the time inside the login token
        sessionsValidFrom: new Date(Math.floor(now.getTime() / 1000) * 1000),
      };
    }

    await prisma.user.update({
      where: { id: user.id },
      data: {
        ...takeOver,
        googleId: googleId,
        googleLinkedAt: now,
        lastLogin: now,
        profileImage: picture && !user.profileImage.startsWith(UPLOAD_PREFIX) ? picture : undefined,
      },
    });
    await audit({
      userId: user.id,
      action: "auth.google_linked",
      entityType: "USER",
      entityId: user.id,
      details: { passwordReplaced: "replacePassword" in body },
    });

    const response = NextResponse.json({ message: "Google account linked", next: next });
    setLoginCookie(response, await createLoginToken(user.id));
    clearGoogleLinkCookie(response);
    return response;
  } catch (error) {
    return handleError(error);
  }
}
