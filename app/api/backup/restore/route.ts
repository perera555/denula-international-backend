import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/prisma";
import { Role } from "@/app/generated/prisma/enums";
import { MAX_WEB_BACKUP_BYTES, confirmAdminPassword, parseBackup, restoreBackup } from "@/lib/backup";
import { audit } from "@/utils/audit";
import { LOGIN_COOKIE, requireUser } from "@/utils/authentication";
import { ApiError, handleError } from "@/utils/handleError";

export const maxDuration = 120;

// Admin portal > Backup & restore: replace ALL data with a backup file.
//   POST /api/backup/restore  multipart: file, password, confirm=RESTORE
// Administrators only, password asked again, and the whole restore is one
// transaction - if anything fails, the database is not changed.
export async function POST(request: NextRequest) {
  const auth = await requireUser(request);
  if (auth.error) return auth.error;

  try {
    if (auth.user.role != Role.ADMIN) throw new ApiError(403, "Only administrators can restore a backup.");
    const form = await request.formData();
    if (form.get("confirm") != "RESTORE") throw new ApiError(400, "Type RESTORE to confirm.");
    await confirmAdminPassword(auth.user.id, form.get("password"));

    const file = form.get("file");
    if (!(file instanceof File) || file.size == 0) throw new ApiError(400, "Choose a backup file.");
    if (file.size > MAX_WEB_BACKUP_BYTES) {
      throw new ApiError(413, "This backup is too large to restore here. Use the command-line restore: npm run db:restore");
    }
    const doc = parseBackup(await file.text());

    const result = await restoreBackup(doc);

    // the audit log was replaced too - record the restore in the restored data
    const stillThere = await prisma.user.findUnique({ where: { id: auth.user.id }, select: { id: true } });
    await audit({
      userId: stillThere ? auth.user.id : null,
      action: "backup.restored",
      entityType: "SYSTEM",
      details: { backupCreatedAt: doc.createdAt, rows: result.rows, by: auth.user.email },
    });

    const response = NextResponse.json({ message: "Database restored", data: { ...result, signedOut: stillThere == null } });
    if (stillThere == null) response.cookies.delete(LOGIN_COOKIE); // this account is not in the backup
    return response;
  } catch (error) {
    return handleError(error);
  }
}
