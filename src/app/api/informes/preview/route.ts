import { NextRequest, NextResponse } from "next/server";
import { requireApiSession } from "@/lib/auth/server";
import { recordApiAudit } from "@/lib/audit/server";
import { generateInformeData, generateEmailHtml, filterInformeData } from "@/lib/email/informe";
import { generateRdsInformeData, generateRdsEmailHtml, filterRdsInformeData } from "@/lib/email/informe-rds";
import { generateLogsInformeData, generateLogsEmailHtml, filterLogsInformeData } from "@/lib/email/informe-logs";
import { generateVaultsInformeData, generateVaultsEmailHtml } from "@/lib/email/informe-vaults";
import { generateNetworkingInformeData, generateNetworkingEmailHtml } from "@/lib/email/informe-networking";
import { generateDatabasesInformeData, generateDatabasesEmailHtml } from "@/lib/email/informe-databases";

export const dynamic = "force-dynamic";

/**
 * Vista previa web del correo de un informe con el estilo de marca UX
 * Technology: genera el mismo HTML que se envía por correo y lo devuelve
 * como página. Así se puede revisar el informe desde la web sin enviarlo.
 *
 * GET /api/informes/preview?reportType=servers|rds|logs|vaults|databases&provider=all|AWS|HUAWEI CLOUD
 */
export async function GET(request: NextRequest) {
  const startedAt = Date.now();
  const guard = await requireApiSession("inventory:view", request);
  if (guard.response) return guard.response;

  const url = new URL(request.url);
  const reportType = url.searchParams.get("reportType") || "servers";
  const providerParam = url.searchParams.get("provider") || "all";
  const provider: "all" | "AWS" | "HUAWEI CLOUD" =
    providerParam === "AWS" || providerParam === "HUAWEI CLOUD" ? providerParam : "all";

  try {
    let html: string;

    if (reportType === "rds") {
      const full = await generateRdsInformeData();
      const data = provider === "all" ? full : filterRdsInformeData(full, provider);
      html = generateRdsEmailHtml(data);
    } else if (reportType === "logs") {
      const full = await generateLogsInformeData();
      const data = provider === "all" ? full : filterLogsInformeData(full, provider);
      html = generateLogsEmailHtml(data);
    } else if (reportType === "vaults") {
      const data = await generateVaultsInformeData();
      html = generateVaultsEmailHtml(data);
    } else if (reportType === "networking") {
      const data = await generateNetworkingInformeData();
      html = generateNetworkingEmailHtml(data);
    } else if (reportType === "databases") {
      const data = await generateDatabasesInformeData();
      html = generateDatabasesEmailHtml(data);
    } else {
      const full = await generateInformeData();
      const data = provider === "all" ? full : filterInformeData(full, provider);
      html = generateEmailHtml(data);
    }

    await recordApiAudit(request, guard.session, {
      action: "informes.preview",
      category: "export",
      result: "success",
      statusCode: 200,
      startedAt,
      metadata: { reportType, provider },
    });

    return new NextResponse(html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  } catch (e: any) {
    const message = e?.message || "Error generando la vista previa";
    console.error("[informes] preview error:", message);
    await recordApiAudit(request, guard.session, {
      action: "informes.preview",
      category: "export",
      result: "error",
      statusCode: 500,
      startedAt,
      metadata: { reportType, provider, error: message },
    });
    return new NextResponse(
      `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Error</title></head><body style="font-family:sans-serif;padding:40px;"><h2>Error generando la vista previa</h2><p>${message.replace(/</g, "&lt;")}</p></body></html>`,
      { status: 500, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }
}
