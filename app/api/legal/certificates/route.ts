import { NextRequest, NextResponse } from "next/server";
import { PRIVILEGES } from "@/lib/privileges";
import { readStoredFile } from "@/lib/storage";
import { saveFile } from "@/lib/storage";
import { requirePrivilege } from "@/utils/authentication";
import { audit } from "@/utils/audit";
import { ApiError, handleError } from "@/utils/handleError";
import { searchParam } from "@/utils/params";

// Licence / registration certificates kept for the company's own records.
// They are PRIVATE: only people with "legal:edit" can upload or open them.
// The website never links to these files.
const FOLDER = "legal-certificates";
const KEY_PATTERN = /^legal-certificates\/[0-9a-f-]{36}\.(pdf|jpg|png|webp)$/;

const MIME: Record<string, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

// Upload (multipart "file", PDF/JPG/PNG/WEBP up to 10 MB).
// Returns the key to store on the licence record.
export async function POST(request: NextRequest) {
  const auth = await requirePrivilege(request, PRIVILEGES.LEGAL_EDIT);
  if (auth.error) {
    return auth.error;
  }

  try {
    const file = (await request.formData()).get("file");
    if (!(file instanceof File) || file.size == 0) {
      throw new ApiError(400, "file: Please choose a certificate file.");
    }
    const key = await saveFile(file, { folder: FOLDER });

    await audit({
      userId: auth.user.id,
      action: "legal.certificate_uploaded",
      entityType: "LEGAL",
      entityId: key,
      details: { fileName: file.name, size: file.size },
    });

    return NextResponse.json(
      { message: "Certificate uploaded", data: { key, fileName: file.name } },
      { status: 201 },
    );
  } catch (error) {
    return handleError(error);
  }
}

// Open a certificate: /api/legal/certificates?key=legal-certificates/<id>.pdf
export async function GET(request: NextRequest) {
  const auth = await requirePrivilege(request, PRIVILEGES.LEGAL_EDIT);
  if (auth.error) {
    return auth.error;
  }

  try {
    const key = searchParam(request, "key") ?? "";
    if (!KEY_PATTERN.test(key)) {
      throw new ApiError(400, "Invalid certificate key.");
    }

    const file = await readStoredFile(key);
    const extension = key.slice(key.lastIndexOf(".") + 1);

    await audit({
      userId: auth.user.id,
      action: "legal.certificate_viewed",
      entityType: "LEGAL",
      entityId: key,
    });

    return new NextResponse(new Uint8Array(file), {
      headers: {
        "Content-Type": MIME[extension],
        "Content-Length": String(file.length),
        "Content-Disposition": `inline; filename="certificate.${extension}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    return handleError(error);
  }
}
