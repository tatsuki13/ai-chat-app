import { NextResponse } from "next/server";
import { prisma } from "../../../../lib/prisma";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const query = new URL(request.url).searchParams.get("q")?.trim() ?? "";

  try {
    const sessions = await prisma.session.findMany({
      where: {
        participantCode: {
          not: "",
          contains: query.replace(/[\\%_]/g, "\\$&"),
          mode: "insensitive",
        },
      },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: 12,
      select: { id: true, participantCode: true },
    });

    return NextResponse.json({
      suggestions: sessions.flatMap(({ id, participantCode }) =>
        participantCode ? [{ id, participantCode }] : [],
      ),
    });
  } catch (error) {
    console.error("Failed to search participant codes", error);
    return NextResponse.json(
      { error: "Failed to search participant codes" },
      { status: 500 },
    );
  }
}
