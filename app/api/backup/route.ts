import { NextRequest, NextResponse } from "next/server";
import { Role } from "@/app/generated/prisma/enums";
import { MAX_WEB_BACKUP_BYTES, confirmAdminPassword, createBackup } from "@/lib/backup";
import { audit } from "@/utils/audit";
import { requireUser } from "@/utils/authentication";
import { ApiError, handleError } from "@/utils/handleError";

export const maxDuration = 120;

// Admin portal > Backup & restore: download the whole database as one JSON file.
//   POST /api/backup  { password }  (administrators only, password asked again)
export async function POST(request: NextRequest) {
  const auth = await requireUser(request);
  if (auth.error) return auth.error;

  try {
    if (auth.user.role != Role.ADMIN) throw new ApiError(403, "Only administrators can make a database backup.");
    const body = await request.json().catch(() => null);
    await confirmAdminPassword(auth.user.id, body?.password);

    const doc = await createBackup();
    const text = JSON.stringify(doc);
    if (Buffer.byteLength(text) > MAX_WEB_BACKUP_BYTES) {
      throw new ApiError(413, "The database is too large to download here. Use the command-line backup: npm run db:backup");
    }

    await audit({
      userId: auth.user.id,
      action: "backup.downloaded",
      entityType: "SYSTEM",
      details: { tables: Object.keys(doc.counts).length, rows: Object.values(doc.counts).reduce((a, b) => a + b, 0) },
    });

    const stamp = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Colombo" }).slice(0, 16).replace(" ", "_").replace(":", "-");
    return new NextResponse(text, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="denula-backup-${stamp}.json"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return handleError(error);
  }
}
