import { NextRequest, NextResponse } from "next/server";
import { recordApiAudit } from "@/lib/audit/server";
import { requireApiSession } from "@/lib/auth/server";
import { getEc2BackupCosts } from "@/lib/billing/ec2-backup-costs";
import { defaultRange } from "@/lib/billing/explorer-params";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(request: NextRequest) {
  const startedAt = Date.now();
  try {
    const guard = await requireApiSession("billing:view", request);
    if (guard.response) return guard.response;

    const { searchParams } = new URL(request.url);
    const fallback = defaultRange();
    const start = searchParams.get("start") || fallback.start;
    const end = searchParams.get("end") || fallback.end;
    if (!DATE_RE.test(start) || !DATE_RE.test(end) || start > end) {
      return NextResponse.json(
        { success: false, error: "Rango de fechas inválido (YYYY-MM-DD, start ≤ end)" },
        { status: 400 },
      );
    }

    const granularity = searchParams.get("granularity") === "MONTHLY" ? "MONTHLY" : "DAILY";
    const accounts: string[] = [];
    for (const raw of searchParams.getAll("accounts")) {
      for (const part of raw.split(",")) {
        const value = part.trim();
        if (value) accounts.push(value);
      }
    }

    const result = await getEc2BackupCosts({ start, end, granularity, accounts });

    await recordApiAudit(request, guard.session, {
      action: "billing.explorer.ec2Backups",
      result: "success",
      statusCode: 200,
      startedAt,
      metadata: {
        start,
        end,
        granularity,
        rows: result.rows.length,
        total: result.totals.ce,
      },
    });

    return NextResponse.json(result);
  } catch {
    const guard = await requireApiSession(undefined, request);
    if (guard.session) {
      await recordApiAudit(request, guard.session, {
        action: "billing.explorer.ec2Backups",
        result: "error",
        statusCode: 500,
        startedAt,
      });
    }
    return NextResponse.json({ success: false }, { status: 500 });
  }
}
