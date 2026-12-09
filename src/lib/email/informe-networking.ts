/**
 * Informe semanal de backups de configuración de equipos de telecomunicaciones
 * (FortiGate de Fortinet y pfSense). Correo independiente enviado cada lunes
 * a las 7 AM (hora Colombia), una hora después del backup de las 6 AM.
 *
 * Los respaldos se almacenan en buckets S3 por cuenta bajo el prefijo
 * {tipo}/{equipo}/{YYYY}/{MM}/{DD}/ y el informe cubre el lunes más reciente.
 */

import { queryAudit } from "@/lib/db/pool";
import { getLatestMondayBogota } from "@/lib/backups/aws-networking";
import { brandHead, brandHeader, brandFooter } from "@/lib/email/brand";

// ── Types ──

export type NetworkingDeviceEntry = {
  accountId: string;
  accountName: string;
  deviceType: string; // fortigate | pfsense
  deviceName: string;
  bucketName: string;
  fileName: string;
  sizeBytes: number;
  status: string; // COMPLETED | NO_BACKUP | EMPTY
};

export type NetworkingAccountSummary = {
  accountId: string;
  accountName: string;
  bucketName: string;
  deviceCount: number;
  completed: number;
  missing: number;
  totalBytes: number;
  devices: NetworkingDeviceEntry[];
};

export type NetworkingInformeData = {
  generatedAt: string;
  dateLabel: string;
  backupDate: string; // YYYYMMDD del lunes cubierto
  totalDevices: number;
  completedDevices: number;
  missingDevices: number;
  fortigateCount: number;
  pfsenseCount: number;
  coveragePct: number;
  totalBytes: number;
  accounts: NetworkingAccountSummary[];
};

// ── Helpers ──

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function deviceTypeLabel(type: string): string {
  return type === "pfsense" ? "pfSense" : "FortiGate";
}

/** Etiqueta legible (es-CO) para una fecha YYYYMMDD. */
function ymdToLabel(ymd: string): string {
  const d = new Date(Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8)));
  return d.toLocaleDateString("es-CO", { weekday: "long", year: "numeric", month: "long", day: "numeric" });
}

/** YYYYMMDD desplazado n días. */
function shiftYmd(ymd: string, days: number): string {
  const d = new Date(Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8)));
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
}

// ── Data generation ──

export async function generateNetworkingInformeData(backupDate?: string): Promise<NetworkingInformeData> {
  let target = backupDate || getLatestMondayBogota().ymd;
  const now = new Date();

  const queryRows = (ymd: string) =>
    queryAudit<{
      account_id: string;
      account_name: string;
      device_type: string;
      device_name: string;
      bucket_name: string;
      file_name: string;
      size_bytes: string;
      status: string;
    }>(
      `SELECT account_id, account_name, device_type, device_name, bucket_name, file_name, size_bytes, status
       FROM networking_backups
       WHERE backup_date = $1
       ORDER BY account_name ASC, device_name ASC`,
      [ymd],
    );

  let res = await queryRows(target);

  // Fallback: si el lunes más reciente aún no tiene datos (p. ej. lunes antes
  // de las 6 AM, cuando el backup todavía no se sube a S3), se muestra el
  // lunes anterior — el informe web nunca queda vacío un lunes temprano.
  if (!backupDate && res.rows.length === 0) {
    for (let i = 1; i <= 3; i++) {
      const prev = shiftYmd(target, -7 * i);
      const prevRes = await queryRows(prev);
      if (prevRes.rows.length > 0) {
        target = prev;
        res = prevRes;
        break;
      }
    }
  }

  // Group by account
  const byAccount = new Map<string, NetworkingDeviceEntry[]>();
  for (const r of res.rows) {
    if (!byAccount.has(r.account_id)) byAccount.set(r.account_id, []);
    byAccount.get(r.account_id)!.push({
      accountId: r.account_id,
      accountName: r.account_name || "N/A",
      deviceType: r.device_type,
      deviceName: r.device_name,
      bucketName: r.bucket_name || "",
      fileName: r.file_name || "",
      sizeBytes: Number(r.size_bytes || 0),
      status: r.status,
    });
  }

  const accounts: NetworkingAccountSummary[] = [];
  let totalDevices = 0;
  let completedDevices = 0;
  let missingDevices = 0;
  let fortigateCount = 0;
  let pfsenseCount = 0;
  let totalBytes = 0;

  for (const [accountId, devices] of byAccount) {
    const completed = devices.filter((d) => d.status === "COMPLETED").length;
    const missing = devices.filter((d) => d.status !== "COMPLETED").length;
    const bytes = devices.reduce((a, d) => a + d.sizeBytes, 0);

    accounts.push({
      accountId,
      accountName: devices[0].accountName,
      bucketName: devices[0].bucketName,
      deviceCount: devices.length,
      completed,
      missing,
      totalBytes: bytes,
      devices,
    });

    totalDevices += devices.length;
    completedDevices += completed;
    missingDevices += missing;
    totalBytes += bytes;
    for (const d of devices) {
      if (d.deviceType === "pfsense") pfsenseCount++;
      else fortigateCount++;
    }
  }

  // Sort accounts A-Z
  accounts.sort((a, b) => a.accountName.localeCompare(b.accountName));

  const coveragePct = totalDevices ? Math.round((completedDevices / totalDevices) * 100) : 0;

  return {
    generatedAt: now.toISOString(),
    dateLabel: ymdToLabel(target),
    backupDate: target,
    totalDevices,
    completedDevices,
    missingDevices,
    fortigateCount,
    pfsenseCount,
    coveragePct,
    totalBytes,
    accounts,
  };
}

// ── Email HTML ──

export function generateNetworkingEmailHtml(data: NetworkingInformeData): string {
  const { accounts, totalDevices, completedDevices, missingDevices, fortigateCount, pfsenseCount, coveragePct, dateLabel } = data;

  const accountSections = accounts.map((acct) => {
    const deviceRows = acct.devices.map((d) => {
      const ok = d.status === "COMPLETED";
      const sc = ok ? "#1E8E3E" : "#D93025";
      const sb = ok ? "#E8F5EE" : "#FCEBEA";
      const label = ok ? "COMPLETADO" : d.status === "EMPTY" ? "VACÍO (0B)" : "SIN BACKUP";
      return `<tr style="${ok ? "" : "background:#FCEBEA;"}">
        <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:13px;font-weight:500;color:#12023C;">${esc(d.deviceName)}<div style="font-size:11px;font-weight:400;color:#6B6B8D;margin-top:2px;">${deviceTypeLabel(d.deviceType)}</div></td>
        <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:12px;color:#6B6B8D;font-family:monospace;">${esc(d.fileName || "—")}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:12px;"><span style="display:inline-block;padding:2px 8px;border-radius:9999px;font-size:11px;font-weight:600;color:${sc};background:${sb};${ok ? "" : "border:1px solid #D93025;"}">${label}</span></td>
        <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:12px;color:#6B6B8D;text-align:right;white-space:nowrap;">${formatBytes(d.sizeBytes)}</td>
      </tr>`;
    }).join("");

    const missingBanner = acct.missing > 0
      ? `<p style="font-size:12px;font-weight:600;color:#D93025;background:#FCEBEA;border:1px solid #F0B8B3;border-radius:6px;padding:8px 12px;margin:0 0 12px;">⚠ ${acct.missing} equipo(s) SIN BACKUP en esta cuenta</p>`
      : "";

    return `
    <div style="margin-bottom:24px;">
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:12px;">
        <tr>
          <td style="font-size:15px;font-weight:600;color:#12023C;">${esc(acct.accountName)}</td>
          <td align="right" style="font-size:12px;color:#6B6B8D;">${esc(acct.bucketName)}</td>
        </tr>
      </table>
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:16px;">
        <tr>
          <td width="33%" style="padding:10px 12px;background:#F4F2FA;border-radius:6px 0 0 6px;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Equipos</div>
            <div style="font-size:20px;font-weight:700;color:#12023C;margin-top:2px;">${acct.deviceCount}</div>
          </td>
          <td width="33%" style="padding:10px 12px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Completados</div>
            <div style="font-size:20px;font-weight:700;color:#1E8E3E;margin-top:2px;">${acct.completed}</div>
          </td>
          <td width="34%" style="padding:10px 12px;background:#F4F2FA;border-radius:0 6px 6px 0;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Sin backup</div>
            <div style="font-size:20px;font-weight:700;color:${acct.missing > 0 ? "#D93025" : "#6B6B8D"};margin-top:2px;">${acct.missing}</div>
          </td>
        </tr>
      </table>
      ${missingBanner}
      ${deviceRows ? `
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;border:1px solid #E0DDED;border-radius:8px;overflow:hidden;">
        <thead>
          <tr style="background:#561EEA;">
            <th align="left" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Equipo</th>
            <th align="left" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Archivo de configuración</th>
            <th align="left" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Estado</th>
            <th align="right" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Tamaño</th>
          </tr>
        </thead>
        <tbody>${deviceRows}</tbody>
      </table>
      ` : `<p style="font-size:13px;color:#6B6B8D;margin:0;">Sin equipos registrados.</p>`}
    </div>`;
  }).join("");

  return `<!DOCTYPE html>
<html lang="es">
<head>
${brandHead(`Informe semanal de backups de telecomunicaciones — ${esc(dateLabel)}`)}
</head>
<body style="margin:0;padding:0;background:#F4F2FA;font-family:'Montserrat','Segoe UI',Arial,sans-serif;">
<center style="width:100%;padding:24px 0;">
<table cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:960px;width:100%;margin:0 auto;">

  ${brandHeader("Informe semanal de backups de telecomunicaciones", esc(dateLabel))}

  <tr>
    <td style="background:#ffffff;padding:24px 32px;border-left:1px solid #E0DDED;border-right:1px solid #E0DDED;">
      <div style="font-size:16px;font-weight:600;color:#12023C;margin-bottom:6px;">Resumen ejecutivo — FortiGate y pfSense</div>
      <div style="font-size:12px;color:#6B6B8D;margin-bottom:16px;">Backups de configuración generados cada lunes a las 6 AM y almacenados en S3.</div>
      ${missingDevices > 0 ? `<div style="font-size:13px;font-weight:700;color:#ffffff;background:#D93025;border-radius:8px;padding:12px 16px;margin-bottom:16px;">⚠ ${missingDevices} equipo(s) SIN BACKUP — revisar detalle en rojo</div>` : `<div style="font-size:13px;font-weight:600;color:#1E8E3E;background:#E8F5EE;border:1px solid #A3D9B4;border-radius:8px;padding:12px 16px;margin-bottom:16px;">✓ Todos los equipos de telecomunicaciones tienen su backup de configuración</div>`}
      <table cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr>
          <td width="20%" style="padding:12px 14px;background:#F4F2FA;border-radius:8px 0 0 8px;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Total equipos</div>
            <div style="font-size:24px;font-weight:700;color:#12023C;margin-top:4px;">${totalDevices}</div>
          </td>
          <td width="20%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#1E8E3E;text-transform:uppercase;letter-spacing:0.5px;">Completados</div>
            <div style="font-size:24px;font-weight:700;color:#1E8E3E;margin-top:4px;">${completedDevices}</div>
          </td>
          <td width="20%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#D93025;text-transform:uppercase;letter-spacing:0.5px;">Sin backup</div>
            <div style="font-size:24px;font-weight:700;color:#D93025;margin-top:4px;">${missingDevices}</div>
          </td>
          <td width="20%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">FortiGate / pfSense</div>
            <div style="font-size:24px;font-weight:700;color:#12023C;margin-top:4px;">${fortigateCount} / ${pfsenseCount}</div>
          </td>
          <td width="20%" style="padding:12px 14px;background:#F4F2FA;border-radius:0 8px 8px 0;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Cobertura</div>
            <div style="font-size:24px;font-weight:700;color:${coveragePct === 100 ? "#1E8E3E" : coveragePct >= 70 ? "#F9AB00" : "#D93025"};margin-top:4px;">${coveragePct}%</div>
          </td>
        </tr>
      </table>
    </td>
  </tr>

  <tr>
    <td style="background:#ffffff;padding:24px 32px;border-left:1px solid #E0DDED;border-right:1px solid #E0DDED;">
      <div style="background:#E152AE;padding:16px 20px;border-radius:10px 10px 0 0;">
        <table cellpadding="0" cellspacing="0" border="0" width="100%">
          <tr>
            <td>
              <span style="font-size:18px;font-weight:700;color:#ffffff;">Telecomunicaciones — AWS S3</span>
              <span style="font-size:13px;color:rgba(255,255,255,0.8);margin-left:12px;">${accounts.length} cuenta(s) · ${totalDevices} equipos</span>
            </td>
          </tr>
        </table>
      </div>
      <div style="padding:20px;background:#ffffff;border:1px solid #E0DDED;border-top:none;border-radius:0 0 10px 10px;">
        ${accountSections}
      </div>
    </td>
  </tr>

  ${brandFooter(esc(dateLabel))}

</table>
</center>
</body>
</html>`;
}

// ── Email plain text ──

export function generateNetworkingEmailText(data: NetworkingInformeData): string {
  const lines: string[] = [];
  lines.push("MC Inventory — Informe semanal de backups de telecomunicaciones (FortiGate / pfSense)");
  lines.push(data.dateLabel);
  lines.push("");
  lines.push("=== RESUMEN EJECUTIVO ===");
  lines.push(`Total equipos: ${data.totalDevices} (${data.fortigateCount} FortiGate, ${data.pfsenseCount} pfSense)`);
  lines.push(`Completados: ${data.completedDevices}`);
  lines.push(`Sin backup: ${data.missingDevices}`);
  lines.push(`Cobertura: ${data.coveragePct}%`);
  lines.push("");

  for (const acct of data.accounts) {
    lines.push(`-- ${acct.accountName} (${acct.bucketName}) --`);
    lines.push(`  Equipos: ${acct.deviceCount} | Completados: ${acct.completed} | Sin backup: ${acct.missing}`);
    lines.push("");
    for (const d of acct.devices) {
      const flag = d.status === "COMPLETED" ? "" : d.status === "EMPTY" ? "[VACÍO] " : "[SIN BACKUP] ";
      lines.push(`  ${flag}${d.deviceName} (${deviceTypeLabel(d.deviceType)}): ${d.fileName || "—"} | ${formatBytes(d.sizeBytes)}`);
    }
    lines.push("");
  }

  lines.push("—");
  lines.push("UX Technology · MC Inventory");
  lines.push("Informe generado automáticamente");

  return lines.join("\n");
}
