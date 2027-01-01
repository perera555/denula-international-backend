import * as jose from "jose";
import { NextRequest, NextResponse } from "next/server";
import { GOOGLE_STATE_PATH } from "@/lib/google";
import { getSecret } from "@/utils/authentication";

// First Google sign-in for an email that already has a password account.
// Website sign-up does not verify emails, so whoever made that account may not
// own the address. The visitor therefore has to either:
//   - enter the account's password once, or
//   - (Google is authoritative for the address) take the account over: the old
//     password stops working and every other sign-in is ended.
// Until then the proof from Google waits in this short-lived signed cookie.

export const GOOGLE_LINK_COOKIE = "google-link";
const AUDIENCE = "google-link";
const LIFETIME_SECONDS = 10 * 60;

export type PendingGoogleLink = {
  userId: string;
  googleId: string;
  picture?: string;
  next: string;
  authoritative: boolean;
};

export async function setGoogleLinkCookie(response: NextResponse, pending: PendingGoogleLink) {
  // no "sub" and its own audience: can never be used as a login token
  const token = await new jose.SignJWT({ link: pending })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${LIFETIME_SECONDS}s`)
    .sign(getSecret());
  response.cookies.set({
    name: GOOGLE_LINK_COOKIE,
    value: token,
    httpOnly: true,
    secure: process.env.NODE_ENV == "production",
    sameSite: "lax",
    path: GOOGLE_STATE_PATH,
    maxAge: LIFETIME_SECONDS,
  });
}

export async function readGoogleLink(request: NextRequest): Promise<PendingGoogleLink | null> {
  const token = request.cookies.get(GOOGLE_LINK_COOKIE)?.value;
  if (!token) {
    return null;
  }
  try {
    const { payload } = await jose.jwtVerify(token, getSecret(), { audience: AUDIENCE });
    return payload.link as PendingGoogleLink;
  } catch {
    return null; // expired or changed
  }
}

export function clearGoogleLinkCookie(response: NextResponse) {
  response.cookies.delete({ name: GOOGLE_LINK_COOKIE, path: GOOGLE_STATE_PATH });
}
