import { NextRequest, NextResponse } from "next/server";
import { recordApiAudit } from "@/lib/audit/server";
import { requireApiSession } from "@/lib/auth/server";
import { getExplorerFacets } from "@/lib/billing/explorer";
import { parseFacetQuery } from "@/lib/billing/explorer-params";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const startedAt = Date.now();
  try {
    const guard = await requireApiSession("billing:view", request);
    if (guard.response) return guard.response;

    const { searchParams } = new URL(request.url);
    const facetQuery = parseFacetQuery(searchParams);
    if (!facetQuery) {
      return NextResponse.json(
        { success: false, error: "Rango de fechas inválido (YYYY-MM-DD, start ≤ end)" },
        { status: 400 },
      );
    }

    const result = await getExplorerFacets(facetQuery);

    await recordApiAudit(request, guard.session, {
      action: "billing.explorer.facets",
      result: "success",
      statusCode: 200,
      startedAt,
      metadata: {
        dimension: facetQuery.dimension,
        tagKey: facetQuery.tagKey,
        values: result.values.length,
      },
    });

    return NextResponse.json(result);
  } catch {
    const guard = await requireApiSession(undefined, request);
    if (guard.session) {
      await recordApiAudit(request, guard.session, {
        action: "billing.explorer.facets",
        result: "error",
        statusCode: 500,
        startedAt,
      });
    }
    return NextResponse.json({ success: false }, { status: 500 });
  }
}
