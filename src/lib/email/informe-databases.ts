import { queryAudit } from "@/lib/db/pool";
import { getBogotaNow } from "@/lib/backups/scheduler";
import { brandHead, brandHeader, brandFooter, UX_LOGO_SRC } from "@/lib/email/brand";
import { getInventoryItems } from "./compliance";

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function statusColor(status: string): string {
  const s = status.toLowerCase();
  if (["running", "available", "active", "ok"].includes(s)) return "#1E8E3E";
  if (["stopped", "inactive"].includes(s)) return "#6B6B8D";
  return "#F9AB00";
}

function updateStatusColor(status: string): string {
  const s = status.toLowerCase();
  if (s === "actualizada") return "#1E8E3E";
  if (s === "patch disponible") return "#F9AB00";
  if (s === "fin de soporte") return "#D93025";
  if (s === "evaluar upgrade mayor") return "#E152AE";
  return "#6B6B8D";
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

export type DatabasesInformeData = {
  generatedAt: string;
  dateLabel: string;
  totalDatabases: number;
  awsCount: number;
  huaweiCount: number;
  runningCount: number;
  databases: DatabaseReportRow[];
};

export type DatabaseReportRow = {
  provider: string;
  accountName: string;
  dbName: string;
  engine: string;
  version: string;
  status: string;
  endpoint: string;
  latestPatch?: string;
  updateStatus?: string;
  updateObservation?: string;
};

export async function generateDatabasesInformeData(): Promise<DatabasesInformeData> {
  const { day } = getBogotaNow();
  const dateLabel = new Intl.DateTimeFormat("es-CO", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(new Date());

  // Misma fuente —y mismo conteo— que el módulo de Bases de Datos: items del
  // inventario (caché), enriquecidos con versión/patch desde database_inventory.
  // NO se lee database_inventory directamente: su UNIQUE (provider, account_id,
  // name) colapsa items que comparten nombre (p. ej. instancia RDS + recurso
  // cluster DocumentDB) y el total dejaría de coincidir con el módulo.
  const DB_SERVICES = new Set(["RDS", "Aurora", "DocumentDB", "DDS", "ElastiCache"]);
  const items = (await getInventoryItems()).filter((i) => DB_SERVICES.has(i.service));

  // Enriquecer con latest_patch / update_status / update_observation (mismo
  // join que usa GET /api/informes para la UI)
  let enriched = items;
  try {
    const res = await queryAudit<{
      provider: string;
      account_id: string;
      name: string;
      latest_patch: string;
      update_status: string;
      update_observation: string;
    }>(
      `SELECT provider, account_id, name, latest_patch, update_status, update_observation
       FROM database_inventory WHERE latest_patch != ''`,
    );
    const dbMap = new Map<string, { latestPatch: string; updateStatus: string; updateObservation: string }>();
    for (const r of res.rows || []) {
      dbMap.set(`${r.provider}|${r.account_id}|${r.name}`, {
        latestPatch: r.latest_patch,
        updateStatus: r.update_status,
        updateObservation: r.update_observation,
      });
    }
    enriched = items.map((item) => {
      const vi = dbMap.get(`${item.provider}|${item.accountId}|${item.name}`);
      if (!vi) return item;
      return { ...item, latestPatch: vi.latestPatch, updateStatus: vi.updateStatus, updateObservation: vi.updateObservation };
    });
  } catch { /* si la tabla no existe aún, se reporta sin datos de versión */ }

  const rows: DatabaseReportRow[] = enriched.map((r) => ({
    provider: r.provider || "N/A",
    accountName: r.accountName || "N/A",
    dbName: r.name || "N/A",
    engine: r.engine || r.operatingSystem || "N/A",
    version: r.engineVersion || "N/A",
    status: r.status || "N/A",
    endpoint: r.host || "N/A",
    latestPatch: r.latestPatch || "",
    updateStatus: r.updateStatus || "",
    updateObservation: r.updateObservation || "",
  }));

  return {
    generatedAt: new Date().toISOString(),
    dateLabel,
    totalDatabases: rows.length,
    awsCount: rows.filter((r) => r.provider === "AWS").length,
    huaweiCount: rows.filter((r) => r.provider === "HUAWEI CLOUD").length,
    runningCount: rows.filter((r) => ["running", "available", "active", "ok"].includes(r.status.toLowerCase())).length,
    databases: rows,
  };
}

// Alternative: generate from InventoryItem[] (for manual send from UI)
export function generateDatabasesInformeFromItems(items: DatabaseReportRow[]): DatabasesInformeData {
  const dateLabel = new Intl.DateTimeFormat("es-CO", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(new Date());

  return {
    generatedAt: new Date().toISOString(),
    dateLabel,
    totalDatabases: items.length,
    awsCount: items.filter((r) => r.provider === "AWS").length,
    huaweiCount: items.filter((r) => r.provider === "HUAWEI CLOUD").length,
    runningCount: items.filter((r) => ["running", "available", "active", "ok"].includes(r.status.toLowerCase())).length,
    databases: items,
  };
}

export function generateDatabasesEmailHtml(data: DatabasesInformeData): string {
  const { databases, dateLabel, totalDatabases, awsCount, huaweiCount, runningCount } = data;

  // Group by account for per-account sections
  const byAccount = new Map<string, DatabaseReportRow[]>();
  for (const db of databases) {
    const key = `${db.provider}|${db.accountName}`;
    let list = byAccount.get(key);
    if (!list) { list = []; byAccount.set(key, list); }
    list.push(db);
  }

  // Summary table: account → count
  const summaryRows = [...byAccount.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, dbs]) => {
      const [provider, account] = key.split("|");
      const running = dbs.filter(d => ["running", "available", "active", "ok"].includes(d.status.toLowerCase())).length;
      const needsPatch = dbs.filter(d => d.updateStatus === "Patch Disponible").length;
      const eol = dbs.filter(d => d.updateStatus === "Fin de Soporte").length;
      return `<tr>
        <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:12px;color:#6B6B8D;">${esc(provider)}</td>
        <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:13px;font-weight:500;color:#12023C;">${esc(account)}</td>
        <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:12px;text-align:center;color:#12023C;">${dbs.length}</td>
        <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:12px;text-align:center;color:#1E8E3E;">${running}</td>
        ${needsPatch > 0 ? `<td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:12px;text-align:center;color:#F9AB00;">${needsPatch}</td>` : `<td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:12px;text-align:center;color:#6B6B8D;">0</td>`}
        ${eol > 0 ? `<td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:12px;text-align:center;color:#D93025;font-weight:600;">${eol}</td>` : `<td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:12px;text-align:center;color:#6B6B8D;">0</td>`}
      </tr>`;
    }).join("");

  // Per-account detail sections
  const accountSections = [...byAccount.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, dbs]) => {
      const [provider, account] = key.split("|");
      const rows = dbs.map(db => `
        <tr>
          <td style="padding:6px 8px;border-bottom:1px solid #E0DDED;font-size:12px;font-weight:500;color:#12023C;">${esc(db.dbName)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #E0DDED;font-size:11px;font-family:monospace;color:#561EEA;">${esc(db.engine)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #E0DDED;font-size:11px;color:${statusColor(db.status)};font-weight:600;">${esc(db.status)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #E0DDED;font-size:10px;color:#6B6B8D;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(db.endpoint)}">${esc(db.endpoint)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #E0DDED;font-size:11px;font-family:monospace;color:#8A5A00;">${esc(db.version)}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #E0DDED;font-size:11px;font-family:monospace;color:#1E8E3E;">${esc(db.latestPatch || "—")}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #E0DDED;font-size:11px;font-weight:600;color:${updateStatusColor(db.updateStatus || "")};">${esc(db.updateStatus || "—")}</td>
          <td style="padding:6px 8px;border-bottom:1px solid #E0DDED;font-size:10px;color:#6B6B8D;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(db.updateObservation || "")}">${esc(db.updateObservation || "")}</td>
        </tr>
      `).join("");

      return `
      <div style="margin-bottom:20px;">
        <div style="font-size:14px;font-weight:600;color:#12023C;margin-bottom:8px;">${esc(account)} <span style="font-size:11px;color:#6B6B8D;font-weight:400;">(${esc(provider)})</span></div>
        <table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;border:1px solid #E0DDED;border-radius:6px;overflow:hidden;">
          <thead>
            <tr style="background:#561EEA;">
              <th align="left" style="padding:6px 8px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Base de datos</th>
              <th align="left" style="padding:6px 8px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Motor</th>
              <th align="left" style="padding:6px 8px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Estado</th>
              <th align="left" style="padding:6px 8px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Endpoint</th>
              <th align="left" style="padding:6px 8px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Versión</th>
              <th align="left" style="padding:6px 8px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Último Patch</th>
              <th align="left" style="padding:6px 8px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Estado Act.</th>
              <th align="left" style="padding:6px 8px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Observación</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
    }).join("");

  return `<!DOCTYPE html>
<html lang="es">
<head>
${brandHead(`Informe de bases de datos — ${dateLabel}`)}
</head>
<body style="margin:0;padding:0;background:#F4F2FA;font-family:'Montserrat','Segoe UI',Arial,sans-serif;">

<!-- Header de marca: gradiente morado → magenta con logo blanco 56px -->
<div bgcolor="#561EEA" style="background:linear-gradient(135deg,#561EEA 0%,#E152AE 100%);background-color:#561EEA;padding:26px 32px;">
  <table cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:960px;margin:0 auto;">
    <tr>
      <td style="vertical-align:middle;width:1%;white-space:nowrap;padding-right:18px;">
        <img src="${UX_LOGO_SRC}" alt="UX Technology" height="56" style="display:block;height:56px;" />
      </td>
      <td style="vertical-align:middle;text-align:left;">
        <div style="font-size:24px;font-weight:700;color:#ffffff;letter-spacing:-0.5px;">MC Inventory</div>
        <div style="font-size:14px;font-weight:600;color:#F1E9FF;margin-top:3px;">Informe de bases de datos</div>
      </td>
      <td align="right" style="vertical-align:middle;white-space:nowrap;">
        <div style="font-size:13px;font-weight:600;color:#ffffff;background:rgba(255,255,255,0.2);border-radius:9999px;padding:6px 14px;display:inline-block;">${dateLabel}</div>
      </td>
    </tr>
  </table>
</div>

<!-- Title -->
<div style="padding:24px 32px 0;max-width:960px;margin:0 auto;">
  <div style="font-size:20px;font-weight:700;color:#12023C;">Informe de bases de datos</div>
  <div style="font-size:13px;color:#6B6B8D;margin-top:4px;">${dateLabel}</div>
</div>

<!-- Summary cards -->
<div style="padding:16px 32px;max-width:960px;margin:0 auto;">
  <table cellpadding="0" cellspacing="0" border="0" width="100%">
    <tr>
      ${[
        { label: "Total", value: totalDatabases, color: "#561EEA" },
        { label: "AWS", value: awsCount, color: "#E152AE" },
        { label: "Huawei Cloud", value: huaweiCount, color: "#E9AF78" },
        { label: "Disponibles", value: runningCount, color: "#1E8E3E" },
      ].map((m) => `
        <td style="padding:0 6px;width:25%;">
          <div style="background:#ffffff;border:1px solid #E0DDED;border-radius:10px;padding:14px 16px;border-left:4px solid ${m.color};">
            <div style="font-size:10px;text-transform:uppercase;letter-spacing:0.5px;color:#6B6B8D;font-weight:600;">${m.label}</div>
            <div style="font-size:24px;font-weight:700;color:#12023C;margin-top:4px;">${m.value}</div>
          </div>
        </td>
      `).join("")}
    </tr>
  </table>
</div>

<!-- Summary by account -->
<div style="padding:0 32px 16px;max-width:960px;margin:0 auto;">
  <div style="font-size:15px;font-weight:600;color:#12023C;margin-bottom:10px;">Resumen por cuenta</div>
  <div style="background:#ffffff;border:1px solid #E0DDED;border-radius:10px;overflow:hidden;">
    <table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;">
      <thead>
        <tr style="background:#561EEA;">
          <th align="left" style="padding:6px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Provider</th>
          <th align="left" style="padding:6px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Cuenta</th>
          <th align="center" style="padding:6px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Total</th>
          <th align="center" style="padding:6px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Running</th>
          <th align="center" style="padding:6px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Patch Disp.</th>
          <th align="center" style="padding:6px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">EOL</th>
        </tr>
      </thead>
      <tbody>${summaryRows}</tbody>
    </table>
  </div>
</div>

<!-- Detail by account -->
<div style="padding:0 32px 32px;max-width:960px;margin:0 auto;">
  <div style="font-size:15px;font-weight:600;color:#12023C;margin-bottom:10px;">Detalle por cuenta</div>
  ${accountSections}
</div>

<!-- Footer de marca: navy → morado con logo blanco 32px -->
<div bgcolor="#12023C" style="background:linear-gradient(135deg,#12023C 0%,#561EEA 100%);background-color:#12023C;padding:20px 32px;">
  <table cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:960px;margin:0 auto;">
    <tr>
      <td style="vertical-align:middle;width:1%;white-space:nowrap;padding-right:14px;">
        <img src="${UX_LOGO_SRC}" alt="UX Technology" height="32" style="display:block;height:32px;" />
      </td>
      <td align="right" style="vertical-align:middle;text-align:right;">
        <div style="font-size:13px;font-weight:600;color:#ffffff;">UX Technology · MC Inventory</div>
        <div style="font-size:11px;color:#C4B5F0;margin-top:3px;">Informe generado automáticamente · ${dateLabel}</div>
      </td>
    </tr>
  </table>
</div>

</body>
</html>`;
}

export function generateDatabasesEmailText(data: DatabasesInformeData): string {
  const { databases, dateLabel, totalDatabases, awsCount, huaweiCount, runningCount } = data;
  let text = `INFORME DE BASES DE DATOS — ${dateLabel}\n`;
  text += `${"=".repeat(60)}\n\n`;
  text += `Total: ${totalDatabases} | AWS: ${awsCount} | Huawei: ${huaweiCount} | Disponibles: ${runningCount}\n\n`;
  text += `${"─".repeat(120)}\n`;
  text += `Provider         Cuenta                Base de datos                Motor              Versión        Estado         Endpoint\n`;
  text += `${"─".repeat(120)}\n`;
  for (const db of databases) {
    text += `${db.provider.padEnd(16)} ${db.accountName.padEnd(21)} ${db.dbName.slice(0, 28).padEnd(29)} ${db.engine.padEnd(18)} ${db.version.padEnd(14)} ${db.status.padEnd(14)} ${db.endpoint}\n`;
  }
  text += `${"─".repeat(120)}\n`;
  text += `\nUX Technology · MC Inventory\n`;
  return text;
}
