import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { ApiError } from "@/utils/handleError";

// Rate limits kept in the database, so they hold across Vercel's server
// instances. Keys are hashed: no email or IP address is stored.

const WINDOW_SECONDS = 15 * 60;

export function visitorIp(request: NextRequest) {
  return request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "local";
}

// Counts one attempt for each entry and throws 429 when one is over its limit.
//   await rateLimit("login", [{ who: email, limit: 10 }, { who: ip, limit: 200 }])
// The website's proxy can make many visitors share one IP, so keep the
// per-IP limits generous and the per-account limits tight.
export async function rateLimit(
  action: string,
  entries: { who: string; limit: number }[],
  windowSeconds = WINDOW_SECONDS,
) {
  const slot = Math.floor(Date.now() / 1000 / windowSeconds);
  const expiresAt = new Date((slot + 1) * windowSeconds * 1000);
  for (const { who, limit } of entries) {
    const key = createHash("sha256").update(`${action}|${who}|${windowSeconds}|${slot}`).digest("hex");
    const row = await prisma.rateLimit.upsert({
      where: { key: key },
      create: { key: key, count: 1, expiresAt: expiresAt },
      update: { count: { increment: 1 } },
    });
    if (row.count > limit) {
      const minutes = Math.max(1, Math.ceil((expiresAt.getTime() - Date.now()) / 60_000));
      throw new ApiError(429, `Too many attempts. Please try again in ${minutes} minute${minutes == 1 ? "" : "s"}.`);
    }
  }
}
