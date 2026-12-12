import prisma from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { PublishStatus } from "@/app/generated/prisma/enums";
import { PRIVILEGES } from "@/lib/privileges";
import { isprivileged } from "@/utils/authentication";
import { handleError } from "@/utils/handleError";
import { searchParam } from "@/utils/params";

// Website content blocks: banners, home page text, about page ... (FR-SH-13)
// /api/content?prefix=home.  -> all blocks whose key starts with "home."
// Visitors see PUBLISHED blocks; content editors see all.
export async function GET(request: NextRequest) {
  try {
    const isEditor = await isprivileged(request, PRIVILEGES.CONTENT_EDIT);
    const isLegalEditor = await isprivileged(request, PRIVILEGES.LEGAL_EDIT);
    const prefix = searchParam(request, "prefix");

    const rows = await prisma.siteContent.findMany({
      where: {
        status: isEditor || isLegalEditor ? undefined : PublishStatus.PUBLISHED,
        key: prefix ? { startsWith: prefix } : undefined,
      },
      orderBy: { key: "asc" },
    });

    // Unpublished blocks are only for the people allowed to edit them:
    // legal.* drafts need "legal:edit", everything else "content:edit".
    const content = rows.filter((row) => {
      if (row.status === PublishStatus.PUBLISHED) return true;
      return row.key.startsWith("legal.") ? isLegalEditor : isEditor;
    });

    return NextResponse.json({ message: "Content fetched", data: content });
  } catch (error) {
    return handleError(error);
  }
}
