import { NextRequest, NextResponse } from "next/server";
import { recordApiAudit } from "@/lib/audit/server";
import { requireApiSession } from "@/lib/auth/server";
import { runExplorerQuery } from "@/lib/billing/explorer";
import { parseExplorerQuery } from "@/lib/billing/explorer-params";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const startedAt = Date.now();
  try {
    const guard = await requireApiSession("billing:view", request);
    if (guard.response) return guard.response;

    const { searchParams } = new URL(request.url);
    const query = parseExplorerQuery(searchParams);
    if (!query) {
      return NextResponse.json(
        { success: false, error: "Rango de fechas inválido (YYYY-MM-DD, start ≤ end)" },
        { status: 400 },
      );
    }

    const refresh = searchParams.get("refresh") === "1";
    const result = await runExplorerQuery(query, { refresh });

    await recordApiAudit(request, guard.session, {
      action: "billing.explorer",
      result: "success",
      statusCode: 200,
      startedAt,
      metadata: {
        start: query.start,
        end: query.end,
        granularity: query.granularity,
        groupBy: query.groupBy,
        metric: query.metric,
        groups: result.groups.length,
        total: result.total,
      },
    });

    return NextResponse.json(result);
  } catch {
    const guard = await requireApiSession(undefined, request);
    if (guard.session) {
      await recordApiAudit(request, guard.session, {
        action: "billing.explorer",
        result: "error",
        statusCode: 500,
        startedAt,
      });
    }
    return NextResponse.json({ success: false }, { status: 500 });
  }
}
