import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import * as jose from "jose";
import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { Role, UserStatus } from "@/app/generated/prisma/enums";
import { findOrCreateCustomer } from "@/lib/customers";
import { ensureMembership } from "@/lib/membership";
import { UPLOAD_PREFIX } from "@/lib/profilePhoto";
import {
  GOOGLE_STATE_COOKIE,
  GOOGLE_STATE_PATH,
  googleConfig,
  safeNext,
  websiteUrl,
} from "@/lib/google";
import { clearGoogleLinkCookie, setGoogleLinkCookie } from "@/lib/googleLink";
import { rateLimit, visitorIp } from "@/lib/rateLimit";
import { createLoginToken, setLoginCookie } from "@/utils/authentication";

// Google's public keys, to check the signature of the id_token
const GOOGLE_KEYS = jose.createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs"),
);

type GoogleProfile = {
  sub?: string; // permanent account id - an email can change hands, this cannot
  hd?: string; // Google Workspace domain
  email?: string;
  email_verified?: boolean;
  given_name?: string;
  family_name?: string;
  name?: string;
  picture?: string;
};

// GET /api/auth/google/callback?code=...&state=...
// Google sends the visitor back here:
//   - this Google account is known     -> sign in
//   - the email has a password account -> prove it is theirs first (lib/googleLink.ts)
//   - otherwise                        -> create a new customer account
// then return to the website.
export async function GET(request: NextRequest) {
  const fail = (error: string) => {
    const response = NextResponse.redirect(websiteUrl(`/login?error=${error}`));
    response.cookies.delete({ name: GOOGLE_STATE_COOKIE, path: GOOGLE_STATE_PATH });
    return response;
  };

  const config = googleConfig();
  if (config == null) {
    return fail("google_not_configured");
  }

  const params = request.nextUrl.searchParams;
  if (params.get("error")) {
    return fail("google_cancelled"); // e.g. the visitor pressed "Cancel"
  }

  let saved: { state?: string; next?: string } = {};
  try {
    saved = JSON.parse(request.cookies.get(GOOGLE_STATE_COOKIE)?.value ?? "{}");
  } catch {
    saved = {};
  }
  const code = params.get("code");
  if (!code || !saved.state || params.get("state") != saved.state) {
    return fail("google_failed");
  }

  try {
    await rateLimit("google", [{ who: visitorIp(request), limit: 200 }]);
  } catch {
    return fail("too_many");
  }

  try {
    // Swap the one-time code for the visitor's id_token
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
        grant_type: "authorization_code",
      }),
      signal: AbortSignal.timeout(8000),
    });
    const tokens = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || typeof tokens.id_token != "string") {
      // never log the whole answer: it can hold access tokens
      console.error("Google token exchange failed", tokenResponse.status, tokens.error, tokens.error_description);
      return fail("google_failed");
    }

    const { payload } = await jose.jwtVerify(tokens.id_token, GOOGLE_KEYS, {
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      audience: config.clientId,
    });
    const profile = payload as GoogleProfile;
    if (!profile.sub || !profile.email || profile.email_verified != true) {
      return fail("google_email");
    }
    const googleId = profile.sub;
    const email = profile.email.trim().toLowerCase();
    // Google itself runs this mailbox, so its owner is certain today
    const authoritative = email.endsWith("@gmail.com") || Boolean(profile.hd);
    // Google account photo (always an https address on googleusercontent.com)
    const googlePhoto =
      typeof profile.picture == "string" && profile.picture.startsWith("https://")
        ? profile.picture
        : undefined;

    let user =
      (await prisma.user.findUnique({ where: { googleId: googleId } })) ??
      (await prisma.user.findUnique({ where: { email: email } }));

    if (user != null) {
      // Staff keep using their password (and the admin portal)
      if (user.role != Role.CUSTOMER) {
        return fail("google_staff");
      }
      if (user.status != UserStatus.ACTIVE) {
        return fail("account_inactive");
      }
      if (user.googleId != null && user.googleId != googleId) {
        return fail("google_other_account");
      }
      if (user.googleId == null) {
        const response = NextResponse.redirect(websiteUrl("/login?link=google"));
        await setGoogleLinkCookie(response, {
          userId: user.id,
          googleId: googleId,
          picture: googlePhoto,
          next: safeNext(saved.next),
          authoritative: authoritative,
        });
        response.cookies.delete({ name: GOOGLE_STATE_COOKIE, path: GOOGLE_STATE_PATH });
        return response;
      }
      // use the Google photo unless the customer uploaded their own
      const keepOwnPhoto = user.profileImage.startsWith(UPLOAD_PREFIX);
      user = await prisma.user.update({
        where: { id: user.id },
        data: {
          lastLogin: new Date(),
          profileImage: !keepOwnPhoto && googlePhoto ? googlePhoto : undefined,
        },
      });
    } else {
      // New customer. Google proved the email, so no password is needed:
      // store a random one nobody knows (they can always use Google again).
      const firstName = (profile.given_name || profile.name || email.split("@")[0]).slice(0, 50);
      const lastName = (profile.family_name || "").slice(0, 50);
      const unusablePassword = await bcrypt.hash(randomBytes(32).toString("hex"), 12);

      user = await prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            email: email,
            firstName: firstName,
            lastName: lastName,
            password: unusablePassword,
            role: Role.CUSTOMER,
            lastLogin: new Date(),
            profileImage: googlePhoto,
            googleId: googleId,
            googleLinkedAt: new Date(),
          },
        });
        // link (or create) the customer record, like normal sign-up
        const customer = await findOrCreateCustomer(
          { email: email, firstName: firstName, lastName: lastName || null, userId: created.id },
          tx,
        );
        await ensureMembership(customer.id, tx);
        return created;
      });
    }

    const response = NextResponse.redirect(websiteUrl(safeNext(saved.next)));
    setLoginCookie(response, await createLoginToken(user.id));
    clearGoogleLinkCookie(response);
    response.cookies.delete({ name: GOOGLE_STATE_COOKIE, path: GOOGLE_STATE_PATH });
    return response;
  } catch (error) {
    console.error("Google sign-in failed", error);
    return fail("google_failed");
  }
}
