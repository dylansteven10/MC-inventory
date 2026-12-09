import { NextRequest, NextResponse } from "next/server";
import { recordApiAudit } from "@/lib/audit/server";
import { requireApiSession } from "@/lib/auth/server";
import { getEffectiveRecipients } from "@/lib/email/recipients";
import { sendEmail } from "@/lib/email/sendgrid";
import type { BitacoraRecord } from "@/lib/backups/bitacora";

export const dynamic = "force-dynamic";

type BitacoraStats = {
  totalInstances?: number;
  daysInRange?: number;
  expectedBackups?: number;
  completed?: number;
  completedInstances?: number;
  noBackup?: number;
  effectiveness?: number;
};

export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  const guard = await requireApiSession("inventory:view", request);
  if (guard.response) return guard.response;

  try {
    const body = await request.json();
    const { records, tab, tabLabel, dateFrom, dateTo, filename, stats } = body as {
      records: BitacoraRecord[];
      tab: string;
      tabLabel: string;
      dateFrom: string;
      dateTo: string;
      filename: string;
      stats?: BitacoraStats;
    };

    if (!records || records.length === 0) {
      return NextResponse.json({ success: false, error: "No hay datos para enviar" }, { status: 400 });
    }

    // Get recipients
    const { emails: recipients } = await getEffectiveRecipients();
    if (recipients.length === 0) {
      return NextResponse.json({ success: false, error: "Sin destinatarios configurados" }, { status: 400 });
    }

    // Generate Excel buffer
    const ExcelJS = (await import("exceljs")).default;
    const workbook = new ExcelJS.Workbook();
    workbook.creator = "UX Technology";
    workbook.company = "UX Technology";
    const sheet = workbook.addWorksheet(tabLabel || "Bitácora");

    // Brand band
    sheet.mergeCells(1, 1, 1, 9);
    const titleCell = sheet.getCell(1, 1);
    titleCell.value = `UX Technology | Bitácora — ${tabLabel || tab}`;
    titleCell.font = { name: "Aptos", size: 13, bold: true, color: { argb: "FFFFFFFF" } };
    titleCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF561EEA" } };
    titleCell.alignment = { vertical: "middle" };
    sheet.getRow(1).height = 24;

    // Headers
    const headers = ["Nube", "Cuenta", "Servicio", "Instancia", "ID Instancia", "Fecha", "Tipo", "Estado", "Tamaño"];
    const headerRow = sheet.addRow(headers);
    headerRow.font = { name: "Aptos", size: 9, bold: true, color: { argb: "FFFFFFFF" } };
    headerRow.eachCell((cell) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF12023C" } };
    });
    headerRow.height = 18;

    // Data rows — sorted by provider A-Z, account A-Z
    const sorted = [...records].sort((a, b) => {
      const pc = (a.provider || "").localeCompare(b.provider || "");
      if (pc !== 0) return pc;
      const ac = (a.accountName || "").localeCompare(b.accountName || "");
      if (ac !== 0) return ac;
      return (a.instanceName || "").localeCompare(b.instanceName || "");
    });

    for (const r of sorted) {
      const sizeStr = r.sizeBytes > 0
        ? r.sizeBytes >= 1024 * 1024 * 1024
          ? `${(r.sizeBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
          : r.sizeBytes >= 1024 * 1024
            ? `${(r.sizeBytes / (1024 * 1024)).toFixed(2)} MB`
            : `${(r.sizeBytes / 1024).toFixed(2)} KB`
        : "—";
      const dateStr = r.backupDate
        ? `${r.backupDate.slice(0, 4)}/${r.backupDate.slice(4, 6)}/${r.backupDate.slice(6, 8)}`
        : "—";
      const row = sheet.addRow([
        r.provider === "AWS" ? "AWS" : r.provider === "HUAWEI CLOUD" ? "Huawei Cloud" : (r.provider || ""),
        r.accountName || "",
        r.service || "",
        r.instanceName || "",
        r.resourceId || "",
        dateStr,
        r.backupType === "server" ? "Servidor" : r.backupType === "rds" ? "Base de datos" : r.backupType === "log" ? "Log transaccional" : (r.backupType || ""),
        r.status === "COMPLETED" ? "Completado" : r.status === "NO_BACKUP" ? "Sin backup" : (r.status || ""),
        sizeStr,
      ]);
      const statusCell = row.getCell(8);
      if (r.status === "COMPLETED") statusCell.font = { name: "Aptos", size: 10, color: { argb: "FF1E8E3E" } };
      else if (r.status !== "EMPTY") statusCell.font = { name: "Aptos", size: 10, bold: true, color: { argb: "FFD93025" } };
    }

    // Auto-width columns
    for (let col = 1; col <= headers.length; col++) {
      let maxLen = headers[col - 1].length;
      for (let row = 3; row <= sheet.rowCount; row++) {
        const val = sheet.getCell(row, col).value?.toString() || "";
        if (val.length > maxLen) maxLen = val.length;
      }
      sheet.getColumn(col).width = Math.min(maxLen + 2, 40);
    }

    const buffer = await workbook.xlsx.writeBuffer();
    const base64 = Buffer.from(buffer).toString("base64");

    // Build email HTML (brand manual UX Technology)
    const tabNames: Record<string, string> = { server: "Servidores", rds: "Bases de datos", log: "Logs transaccionales" };
    const tabName = tabNames[tab] || tabLabel || "Bitácora";
    const now = new Date().toLocaleString("es-CO", { timeZone: "America/Bogota" });

    const chips = stats && typeof stats.expectedBackups === "number"
      ? `
    <tr>
      <td style="padding:5px 10px;background:#F4F2FA;border-radius:8px;text-align:center;">
        <div style="font-size:10px;color:#6B6B8D;text-transform:uppercase;letter-spacing:.5px;">Esperados</div>
        <div style="font-family:Montserrat,Arial,sans-serif;font-size:17px;font-weight:700;color:#12023C;">${(stats.expectedBackups ?? 0).toLocaleString("es-CO")}</div>
      </td>
      <td style="padding:5px 10px;background:#F4F2FA;border-radius:8px;text-align:center;">
        <div style="font-size:10px;color:#6B6B8D;text-transform:uppercase;letter-spacing:.5px;">Completados</div>
        <div style="font-family:Montserrat,Arial,sans-serif;font-size:17px;font-weight:700;color:#1E8E3E;">${(stats.completed ?? 0).toLocaleString("es-CO")}</div>
      </td>
      <td style="padding:5px 10px;background:#F4F2FA;border-radius:8px;text-align:center;">
        <div style="font-size:10px;color:#6B6B8D;text-transform:uppercase;letter-spacing:.5px;">Sin backup</div>
        <div style="font-family:Montserrat,Arial,sans-serif;font-size:17px;font-weight:700;color:#D93025;">${(stats.noBackup ?? 0).toLocaleString("es-CO")}</div>
      </td>
      <td style="padding:5px 10px;background:#F4F2FA;border-radius:8px;text-align:center;">
        <div style="font-size:10px;color:#6B6B8D;text-transform:uppercase;letter-spacing:.5px;">Con backup</div>
        <div style="font-family:Montserrat,Arial,sans-serif;font-size:17px;font-weight:700;color:#561EEA;">${(stats.completedInstances ?? 0).toLocaleString("es-CO")}/${(stats.totalInstances ?? 0).toLocaleString("es-CO")}</div>
      </td>
      <td style="padding:5px 10px;background:#F4F2FA;border-radius:8px;text-align:center;">
        <div style="font-size:10px;color:#6B6B8D;text-transform:uppercase;letter-spacing:.5px;">Efectividad</div>
        <div style="font-family:Montserrat,Arial,sans-serif;font-size:17px;font-weight:700;color:#E152AE;">${(stats.effectiveness ?? 0).toFixed(1)}%</div>
      </td>
    </tr>`
      : "";

    const html = `
<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="font-family:Montserrat,Arial,sans-serif;background:#12023C;margin:0;padding:24px 12px;">
  <div style="max-width:960px;margin:0 auto;">
    <div style="background:linear-gradient(135deg,#561EEA,#E152AE);padding:26px 32px;border-radius:14px 14px 0 0;">
      <table width="100%"><tr>
        <td><img src="https://sos.ux.technology/pics/logos/logo-GLPI-250-white.png" alt="UX Technology" width="150" style="display:block;"></td>
        <td style="text-align:right;color:rgba(255,255,255,.8);font-size:12px;">${now}</td>
      </tr></table>
      <h2 style="color:#ffffff;margin:16px 0 4px;font-size:19px;">Bitácora de Backups — ${tabName}</h2>
      <p style="color:rgba(255,255,255,.85);font-size:13px;margin:0;">Rango: ${dateFrom} a ${dateTo} · ${records.length.toLocaleString("es-CO")} registros</p>
    </div>
    <div style="background:#ffffff;padding:22px 32px;border:1px solid #E0DDED;border-radius:0 0 14px 14px;">
      ${chips ? `<table cellpadding="0" cellspacing="6" style="width:100%;border-collapse:separate;border-spacing:3px 0;margin-bottom:16px;"><tr><td colspan="5" style="font-size:11px;color:#6B6B8D;padding-bottom:6px;">Resumen del rango (${stats?.totalInstances ?? 0} en plan × ${stats?.daysInRange ?? 0} días):</td></tr>${chips}</table>` : ""}
      <p style="font-size:13px;color:#12023C;margin:0 0 8px;">Adjunto encontrarán el archivo Excel con la bitácora de backups.</p>
      <p style="font-size:12px;color:#6B6B8D;margin:0;">Este correo fue enviado manualmente desde MC Inventory.</p>
    </div>
    <p style="text-align:center;color:#6B6B8D;font-size:11px;margin-top:14px;">MC Inventory · UX Technology</p>
  </div>
</body></html>`;

    const text = `Bitácora de Backups — ${tabName}\nRango: ${dateFrom} a ${dateTo}\nRegistros: ${records.length}\n\nAdjunto: archivo Excel`;

    await sendEmail({
      to: recipients,
      subject: `[MC Inventory] Bitácora ${tabName} — ${dateFrom} a ${dateTo}`,
      html,
      text,
      attachments: [{
        content: base64,
        filename: filename || `bitacora-${tab}.xlsx`,
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }],
    });

    await recordApiAudit(request, guard.session, {
      action: "data.bitacora.send_email",
      category: "data",
      result: "success",
      statusCode: 200,
      startedAt,
      metadata: { recipients, tab, records: records.length },
    });

    return NextResponse.json({ success: true, recipients });
  } catch (error: any) {
    await recordApiAudit(request, guard.session, {
      action: "data.bitacora.send_email",
      category: "data",
      result: "error",
      statusCode: 500,
      startedAt,
    });
    return NextResponse.json({ success: false, error: error?.message || "Error enviando correo" }, { status: 500 });
  }
}
