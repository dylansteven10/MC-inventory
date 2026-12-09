import { queryAudit } from "@/lib/db/pool";
import {
  accountKey,
  getExpectedLogServers,
  getInventoryItems,
  getLogServerRenames,
  getTwoDaysAgoBogota,
  isServerItem,
  recordLogServerRenames,
  type Coverage,
  type DayWindow,
  type ExpectedLogServer,
  type LogServerRename,
} from "./compliance";
import { resolveRenames } from "./rename-match";
import { brandHead, brandHeader, brandFooter } from "./brand";

export type LogServerDetail = {
  serverName: string;
  bucketName: string;
  region: string;
  sizeBytes: number;
  status: string;
  folderExists: boolean;
  coverage: Coverage;
  /** Nombre nuevo cuando coverage === "RENAMED". */
  renamedTo?: string;
};

export type RecentRename = {
  provider: string;
  accountName: string;
  oldName: string;
  newName: string;
  detectedAt: string | null;
};

export type LogDateDetail = {
  backupDate: string;
  serversOk: number;
  serversTotal: number;
  missingServers: number;
  totalBytes: number;
  servers: LogServerDetail[];
};

export type LogsAccountDetail = {
  accountId: string;
  accountName: string;
  region: string;
  totalEntries: number;
  completedEntries: number;
  missingEntries: number;
  serversTracked: number;
  serversOk: number;
  serversMissing: number;
  serversRenamed: number;
  coveragePct: number;
  datesCovered: number;
  totalBytes: number;
  lastDate: string | null;
  dates: LogDateDetail[];
};

export type LogsProviderReport = {
  provider: string;
  totalEntries: number;
  totalBytes: number;
  accounts: LogsAccountDetail[];
  completedTotal: number;
  missingTotal: number;
  renamedTotal: number;
  successRate: number;
  failureRate: number;
};

export type LogsInformeData = {
  generatedAt: string;
  dateLabel: string;
  day: DayWindow;
  aws: LogsProviderReport;
  huawei: LogsProviderReport;
  recentRenames: RecentRename[];
  globalSummary: {
    totalEntries: number;
    totalBytes: number;
    coveragePct: number;
    missingPct: number;
    expectedServers: number;
    coveredServers: number;
    renamedServers: number;
    missingServers: number;
  };
};

const OK = new Set(["COMPLETED"]);
const MISSING = new Set(["EMPTY", "NO_BACKUP"]);

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatBogota(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("es-CO", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatDateLabel(yyyymmdd: string): string {
  if (!/^\d{8}$/.test(yyyymmdd)) return yyyymmdd || "—";
  const d = new Date(`${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6, 8)}T12:00:00Z`);
  return d.toLocaleDateString("es-CO", { timeZone: "America/Bogota", weekday: "short", year: "numeric", month: "short", day: "numeric" });
}

function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Informe de cumplimiento del DÍA ANTERIOR para logs transaccionales:
 * cruza el roster esperado (manual + histórico) con la carpeta YYYYMMDD
 * de ayer en cada bucket (S3/OBS). Lo ausente sale en rojo como SIN BACKUP.
 */
export async function generateLogsInformeData(day?: DayWindow): Promise<LogsInformeData> {
  const target = day || getTwoDaysAgoBogota();
  const now = new Date();
  let expected = await getExpectedLogServers();

  // Permanently excluded OBS log servers — no longer receive backup
  const PERMANENTLY_EXCLUDED_LOG_SERVERS = new Set([
    "beirut.grupomatrix.local-obs",
    "palermo-obs",
  ]);
  expected = expected.filter((e) => !PERMANENTLY_EXCLUDED_LOG_SERVERS.has(e.serverName.toLowerCase()));

  const byAccount = new Map<string, { provider: string; accountId: string; accountName: string; region: string; expected: typeof expected }>();
  for (const exp of expected) {
    const key = accountKey(exp.provider, exp.accountId, exp.region);
    let entry = byAccount.get(key);
    if (!entry) {
      entry = { provider: exp.provider, accountId: exp.accountId, accountName: exp.accountName, region: exp.region || "", expected: [] };
      byAccount.set(key, entry);
    }
    entry.expected.push(exp);
  }

  const windowRes = await queryAudit<{
    provider: string;
    account_id: string;
    account_name: string;
    region: string;
    bucket_name: string;
    backup_date: string;
    server_name: string;
    folder_exists: boolean;
    size_bytes: number | string;
    status: string;
  }>(
    `SELECT provider, account_id, account_name, region, bucket_name, backup_date, server_name, folder_exists, size_bytes, status
     FROM log_backups WHERE backup_date = $1
     ORDER BY provider, account_id, server_name ASC`,
    [target.ymd],
  );

  const windowByAccount = new Map<string, typeof windowRes.rows>();
  for (const row of windowRes.rows) {
    if (row.server_name === "(sin carpetas)") continue;
    // Permanently excluded OBS log servers
    if (PERMANENTLY_EXCLUDED_LOG_SERVERS.has(row.server_name.toLowerCase())) continue;
    const key = accountKey(row.provider, row.account_id, row.region);
    const list = windowByAccount.get(key);
    if (list) list.push(row);
    else windowByAccount.set(key, [row]);
  }

  for (const [key, rows] of windowByAccount) {
    if (!byAccount.has(key) && rows.length > 0) {
      const first = rows[0];
      byAccount.set(key, {
        provider: first.provider,
        accountId: first.account_id,
        accountName: first.account_name || "N/A",
        region: first.region || "",
        expected: [],
      });
    }
  }

  // Historial de apariciones por servidor (señal temporal del renombre:
  // la carpeta con el nombre nuevo apareció alrededor de cuando desapareció
  // la carpeta con el nombre viejo).
  const seenMap = new Map<string, { firstSeen: string | null; lastSeen: string | null }>();
  try {
    const seenRes = await queryAudit<{ provider: string; account_id: string; server_name: string; first_seen: string | null; last_seen: string | null }>(
      `SELECT provider, account_id, LOWER(server_name) AS server_name, MIN(backup_date)::text AS first_seen, MAX(backup_date)::text AS last_seen
       FROM log_backups WHERE server_name <> '(sin carpetas)'
       GROUP BY provider, account_id, LOWER(server_name)`,
    );
    for (const r of seenRes.rows) {
      seenMap.set(`${r.provider}||${r.account_id}||${r.server_name}`, { firstSeen: r.first_seen, lastSeen: r.last_seen });
    }
  } catch {
    // Sin historial: la señal temporal no filtra candidatos.
  }

  // Inventario actual: si el nombre viejo sigue existiendo como servidor,
  // la carpeta faltante es un backup realmente faltante (no un renombre).
  const inventoryServerKeys = new Set<string>();
  try {
    const items = await getInventoryItems();
    for (const item of items) {
      if (!isServerItem(item)) continue;
      const name = (item.name || "").trim().toLowerCase();
      if (name) inventoryServerKeys.add(`${item.provider}||${item.accountId}||${name}`);
    }
  } catch {
    // Sin inventario: no se bloquea la detección.
  }

  // Renombres detectados en esta corrida (se persisten al final).
  const detectedRenames: LogServerRename[] = [];

  async function buildProviderReport(provider: "AWS" | "HUAWEI CLOUD"): Promise<LogsProviderReport> {
    const providerEntries = [...byAccount.values()].filter((a) => a.provider === provider);

    const accounts = providerEntries.map((acc) => {
      const rows = windowByAccount.get(accountKey(acc.provider, acc.accountId, acc.region)) || [];
      const byServer = new Map<string, (typeof rows)[number]>();
      for (const r of rows) {
        const k = r.server_name.toLowerCase();
        if (!byServer.has(k)) byServer.set(k, r);
      }

      const servers: LogServerDetail[] = [];
      let ok = 0;
      let missing = 0;
      let renamedCount = 0;
      let bytes = 0;
      let region = rows[0]?.region || "";
      const unmatched: Array<{ exp: ExpectedLogServer; rec: (typeof rows)[number] | undefined }> = [];

      for (const exp of acc.expected) {
        const rec = byServer.get(exp.serverName.toLowerCase());
        if (!rec || !rec.folder_exists || !OK.has((rec.status || "").toUpperCase()) || Number(rec.size_bytes || 0) <= 0) {
          unmatched.push({ exp, rec });
          continue;
        }
        servers.push({
          serverName: exp.serverName,
          bucketName: rec.bucket_name || "",
          region: region,
          sizeBytes: Number(rec.size_bytes || 0),
          status: rec.status,
          folderExists: true,
          coverage: "OK",
        });
        ok++;
        bytes += Number(rec.size_bytes || 0);
      }

      // Servidores esperados sin carpeta ese día: puede ser un backup
      // faltante real… o un RENOMBRE (la carpeta existe bajo un nombre
      // nuevo). El match exacto ya falló; se intenta fuzzy por palabras
      // clave compartidas, con señal temporal + inventario como guardas.
      if (unmatched.length > 0) {
        const accountPrefix = `${acc.provider}||${acc.accountId}||`;
        const candidates = [...byServer.values()].map((r) => ({
          name: r.server_name,
          firstSeen: seenMap.get(`${accountPrefix}${r.server_name.toLowerCase()}`)?.firstSeen ?? null,
        }));
        const targets = unmatched
          .filter(({ exp }) => !inventoryServerKeys.has(`${accountPrefix}${exp.serverName.toLowerCase()}`))
          .map(({ exp }) => ({
            name: exp.serverName,
            lastSeen: seenMap.get(`${accountPrefix}${exp.serverName.toLowerCase()}`)?.lastSeen ?? null,
          }));
        const resolved = resolveRenames(targets, candidates);

        for (const { exp, rec } of unmatched) {
          const newName = resolved.get(exp.serverName);
          const newRec = newName ? byServer.get(newName.toLowerCase()) : undefined;
          if (newName && newRec) {
            servers.push({
              serverName: exp.serverName,
              bucketName: newRec.bucket_name || exp.bucketName || "",
              region: region,
              sizeBytes: Number(newRec.size_bytes || 0),
              status: "RENOMBRADO",
              folderExists: true,
              coverage: "RENAMED",
              renamedTo: newName,
            });
            renamedCount++;
            detectedRenames.push({
              provider: acc.provider,
              accountId: acc.accountId,
              accountName: acc.accountName,
              oldName: exp.serverName,
              newName,
            });
            continue;
          }
          servers.push({
            serverName: exp.serverName,
            bucketName: exp.bucketName || rec?.bucket_name || "",
            region: region,
            sizeBytes: rec ? Number(rec.size_bytes || 0) : 0,
            status: rec ? rec.status : "SIN BACKUP",
            folderExists: !!rec?.folder_exists,
            coverage: "MISSING",
          });
          missing++;
        }
      }

      const seen = new Set(acc.expected.map((e) => e.serverName.toLowerCase()));
      for (const [name, rec] of byServer) {
        if (seen.has(name)) continue;
        const good = !!rec.folder_exists && OK.has((rec.status || "").toUpperCase()) && Number(rec.size_bytes || 0) > 0;
        servers.push({
          serverName: rec.server_name,
          bucketName: rec.bucket_name || "",
          region: region,
          sizeBytes: Number(rec.size_bytes || 0),
          status: rec.status,
          folderExists: !!rec.folder_exists,
          coverage: good ? "OK" : "FAILED",
        });
        if (good) { ok++; bytes += Number(rec.size_bytes || 0); }
      }

      servers.sort((a, b) => {
        const rank = (c: Coverage) => (c === "MISSING" ? 0 : c === "FAILED" ? 1 : c === "RENAMED" ? 2 : 3);
        return rank(a.coverage) - rank(b.coverage) || a.serverName.localeCompare(b.serverName);
      });

      const totalServers = acc.expected.length;
      const completed = rows.filter((r) => OK.has((r.status || "").toUpperCase())).length;
      const missingRows = rows.filter((r) => MISSING.has((r.status || "").toUpperCase())).length;

      return {
        accountId: acc.accountId,
        accountName: acc.accountName,
        region,
        totalEntries: rows.length,
        completedEntries: completed,
        missingEntries: missingRows,
        serversTracked: totalServers,
        serversOk: ok,
        serversMissing: missing,
        serversRenamed: renamedCount,
        coveragePct: totalServers ? Math.round(((ok + renamedCount) / totalServers) * 100) : 0,
        datesCovered: rows.length > 0 ? 1 : 0,
        totalBytes: bytes,
        lastDate: rows.length > 0 ? target.ymd : null,
        dates: [
          {
            backupDate: target.ymd,
            serversOk: ok,
            serversTotal: Math.max(totalServers, servers.length),
            missingServers: missing,
            totalBytes: bytes,
            servers,
          },
        ],
      };
    });

    const totalEntries = accounts.reduce((a, c) => a + c.totalEntries, 0);
    const completedTotal = accounts.reduce((a, c) => a + c.completedEntries, 0);
    const missingTotal = accounts.reduce((a, c) => a + c.missingEntries, 0);
    const renamedTotal = accounts.reduce((a, c) => a + c.serversRenamed, 0);
    const totalBytes = accounts.reduce((a, c) => a + c.totalBytes, 0);
    const trackedTotal = accounts.reduce((a, c) => a + c.serversTracked, 0);
    const coveredTotal = accounts.reduce((a, c) => a + c.serversOk, 0) + renamedTotal;

    return {
      provider: provider === "AWS" ? "AWS" : "Huawei Cloud",
      totalEntries,
      totalBytes,
      accounts,
      completedTotal,
      missingTotal,
      renamedTotal,
      successRate: trackedTotal ? Math.round((coveredTotal / trackedTotal) * 100) : 0,
      failureRate: trackedTotal ? Math.round((accounts.reduce((a, c) => a + c.serversMissing, 0) / trackedTotal) * 100) : 0,
    };
  }

  const aws = await buildProviderReport("AWS");
  const huawei = await buildProviderReport("HUAWEI CLOUD");

  // Persistir renombres detectados para que el roster espere el nombre
  // nuevo en adelante (idempotente; falla silencioso si no hay tabla).
  if (detectedRenames.length > 0) {
    await recordLogServerRenames(detectedRenames);
  }

  // Renombres recientes (últimos 30 días) para el callout del informe.
  const renamesCutoff = now.getTime() - 30 * 24 * 60 * 60 * 1000;
  let recentRenames: RecentRename[] = [];
  try {
    recentRenames = (await getLogServerRenames())
      .filter((r) => !r.detectedAt || new Date(r.detectedAt).getTime() >= renamesCutoff)
      .map((r) => ({
        provider: r.provider,
        accountName: r.accountName,
        oldName: r.oldName,
        newName: r.newName,
        detectedAt: r.detectedAt ?? null,
      }));
  } catch {
    recentRenames = [];
  }

  const expectedServers =
    aws.accounts.reduce((a, c) => a + c.serversTracked, 0) + huawei.accounts.reduce((a, c) => a + c.serversTracked, 0);
  const renamedServers = aws.renamedTotal + huawei.renamedTotal;
  const coveredServers =
    aws.accounts.reduce((a, c) => a + c.serversOk, 0) + huawei.accounts.reduce((a, c) => a + c.serversOk, 0) + renamedServers;
  const globalTotal = aws.totalEntries + huawei.totalEntries;
  const globalOk = aws.completedTotal + huawei.completedTotal;
  const globalMissing = aws.missingTotal + huawei.missingTotal;
  const globalBytes = aws.totalBytes + huawei.totalBytes;

  return {
    generatedAt: now.toISOString(),
    dateLabel: target.label,
    day: target,
    aws,
    huawei,
    recentRenames,
    globalSummary: {
      totalEntries: globalTotal,
      totalBytes: globalBytes,
      coveragePct: expectedServers ? Math.round((coveredServers / expectedServers) * 100) : 0,
      missingPct: expectedServers ? Math.round((Math.max(0, expectedServers - coveredServers) / expectedServers) * 100) : 0,
      expectedServers,
      coveredServers,
      renamedServers,
      missingServers: Math.max(0, expectedServers - coveredServers),
    },
  };
}

function providerGradient(provider: string): string {
  return provider === "AWS" ? "#561EEA" : "#E152AE";
}

function renderProviderSection(report: LogsProviderReport): string {
  const gradient = providerGradient(report.provider);
  const providerLabel = report.provider === "AWS" ? "AWS" : "Huawei Cloud";

  const accountSections = report.accounts
    .map((acc) => {
      const day = acc.dates[0];
      const serverRows = (day?.servers || [])
        .map((s) => {
          const missing = s.coverage === "MISSING";
          const failed = s.coverage === "FAILED";
          const renamed = s.coverage === "RENAMED";
          const sc = missing || failed ? "#D93025" : renamed ? "#B45309" : "#1E8E3E";
          const sb = missing || failed ? "#FCEBEA" : renamed ? "#FEF3D9" : "#E8F5EE";
          const label = missing ? "SIN BACKUP" : renamed ? "RENOMBRADO" : failed ? s.status : "COMPLETED";
          return `<tr style="${missing ? "background:#FCEBEA;" : renamed ? "background:#FEFAEB;" : ""}">
            <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:13px;font-weight:500;color:#12023C;">${esc(s.serverName)}${renamed && s.renamedTo ? `<div style="font-size:11px;font-weight:400;color:#6B6B8D;margin-top:2px;">→ ${esc(s.renamedTo)}</div>` : ""}</td>
            <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:12px;color:#6B6B8D;">${esc(s.bucketName)}</td>
            <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:12px;color:#6B6B8D;">${esc(s.region)}</td>
            <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:12px;"><span style="display:inline-block;padding:2px 8px;border-radius:9999px;font-size:11px;font-weight:600;color:${sc};background:${sb};${missing ? "border:1px solid #D93025;" : renamed ? "border:1px solid #F9AB00;" : ""}">${label}</span></td>
            <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:12px;color:#6B6B8D;text-align:right;white-space:nowrap;">${formatBytes(s.sizeBytes)}</td>
          </tr>`;
        })
        .join("");
      const missingBanner = acc.serversMissing > 0
        ? `<p style="font-size:12px;font-weight:600;color:#D93025;background:#FCEBEA;border:1px solid #F0B8B3;border-radius:6px;padding:8px 12px;margin:0 0 12px;">⚠ ${acc.serversMissing} servidor(es) SIN BACKUP de logs en esta cuenta</p>`
        : "";
      const renamedBanner = acc.serversRenamed > 0
        ? `<p style="font-size:12px;font-weight:600;color:#9C6215;background:#FEF3D9;border:1px solid #F9AB00;border-radius:6px;padding:8px 12px;margin:0 0 12px;">↻ ${acc.serversRenamed} servidor(es) RENOMBRADO(S): el backup existe bajo el nombre nuevo (ver detalle)</p>`
        : "";
      const hasRenamed = acc.serversRenamed > 0;
      const cardWidth = hasRenamed ? "20%" : "25%";
      const renamedCard = hasRenamed
        ? `<td width="20%" style="padding:10px 12px;background:#F4F2FA;border-right:1px solid #E0DDED;">
              <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Renombrados</div>
              <div style="font-size:20px;font-weight:700;color:#B45309;margin-top:2px;">${acc.serversRenamed}</div>
            </td>`
        : "";

      return `
      <div style="margin-bottom:24px;">
        <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:12px;">
          <tr>
            <td style="font-size:15px;font-weight:600;color:#12023C;">${esc(acc.accountName)}</td>
            <td align="right" style="font-size:12px;color:#6B6B8D;">${esc(acc.accountId)} · ${esc(acc.region)}</td>
          </tr>
        </table>
        <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:16px;">
          <tr>
            <td width="${cardWidth}" style="padding:10px 12px;background:#F4F2FA;border-radius:6px 0 0 6px;border-right:1px solid #E0DDED;">
              <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Servidores</div>
              <div style="font-size:20px;font-weight:700;color:#12023C;margin-top:2px;">${acc.serversTracked}</div>
            </td>
            <td width="${cardWidth}" style="padding:10px 12px;background:#F4F2FA;border-right:1px solid #E0DDED;">
              <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Completos</div>
              <div style="font-size:20px;font-weight:700;color:#1E8E3E;margin-top:2px;">${acc.serversOk}</div>
            </td>
            ${renamedCard}
            <td width="${cardWidth}" style="padding:10px 12px;background:#F4F2FA;border-right:1px solid #E0DDED;">
              <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Sin backup</div>
              <div style="font-size:20px;font-weight:700;color:#D93025;margin-top:2px;">${acc.serversMissing}</div>
            </td>
            <td width="${cardWidth}" style="padding:10px 12px;background:#F4F2FA;border-radius:0 6px 6px 0;">
              <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Cobertura</div>
              <div style="font-size:20px;font-weight:700;color:#12023C;margin-top:2px;">${acc.coveragePct}%</div>
            </td>
          </tr>
        </table>
        ${missingBanner}
        ${renamedBanner}
        ${serverRows ? `
        <table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;border:1px solid #E0DDED;border-radius:8px;overflow:hidden;">
          <thead>
            <tr style="background:#561EEA;">
              <th align="left" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Servidor</th>
              <th align="left" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Bucket</th>
              <th align="left" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Región</th>
              <th align="left" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Estado</th>
              <th align="right" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Tamaño</th>
            </tr>
          </thead>
          <tbody>${serverRows}</tbody>
        </table>
        ` : `<p style="font-size:13px;color:#6B6B8D;margin:0;">Sin registros.</p>`}
      </div>`;
    })
    .join("");

  return `
  <div style="margin-bottom:32px;">
    <div style="background:${gradient};padding:16px 20px;border-radius:10px 10px 0 0;">
      <table cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr>
          <td>
            <span style="font-size:18px;font-weight:700;color:#ffffff;">${providerLabel}</span>
            <span style="font-size:13px;color:rgba(255,255,255,0.8);margin-left:12px;">${report.accounts.length} cuenta(s) · ${report.totalEntries} registros · ${formatBytes(report.totalBytes)}</span>
          </td>
          <td align="right">
            <span style="display:inline-block;padding:4px 12px;border-radius:9999px;font-size:12px;font-weight:600;color:#ffffff;background:rgba(255,255,255,0.2);">Cobertura: ${report.successRate}%</span>
          </td>
        </tr>
      </table>
    </div>
    <div style="padding:20px;background:#ffffff;border:1px solid #E0DDED;border-top:none;border-radius:0 0 10px 10px;">
      ${accountSections}
    </div>
  </div>`;
}

export function generateLogsEmailHtml(data: LogsInformeData): string {
  const { aws, huawei, globalSummary, dateLabel } = data;

  return `<!DOCTYPE html>
<html lang="es">
<head>
${brandHead(`Informe diario de backups de logs transaccionales — ${esc(dateLabel)}`)}
</head>
<body style="margin:0;padding:0;background:#F4F2FA;font-family:'Montserrat','Segoe UI',Arial,sans-serif;">
<center style="width:100%;padding:24px 0;">
<table cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:960px;width:100%;margin:0 auto;">

  ${brandHeader("Informe diario de backups de logs transaccionales", esc(dateLabel))}

  <tr>
    <td style="background:#ffffff;padding:24px 32px;border-left:1px solid #E0DDED;border-right:1px solid #E0DDED;">
      <div style="font-size:16px;font-weight:600;color:#12023C;margin-bottom:6px;">Resumen ejecutivo — día anterior</div>
      <div style="font-size:12px;color:#6B6B8D;margin-bottom:16px;">Cobertura: ${globalSummary.coveredServers}/${globalSummary.expectedServers} servidores con logs (${globalSummary.coveragePct}%)</div>
      ${globalSummary.missingServers > 0 ? `<div style="font-size:13px;font-weight:700;color:#ffffff;background:#D93025;border-radius:8px;padding:12px 16px;margin-bottom:16px;">⚠ ${globalSummary.missingServers} SERVIDOR(ES) SIN BACKUP DE LOGS — revisar detalle en rojo</div>` : `<div style="font-size:13px;font-weight:600;color:#1E8E3E;background:#E8F5EE;border:1px solid #A3D9B4;border-radius:8px;padding:12px 16px;margin-bottom:16px;">✓ Todos los servidores tienen backup de logs del día anterior</div>`}
      ${globalSummary.renamedServers > 0 ? `<div style="font-size:13px;font-weight:600;color:#9C6215;background:#FEF3D9;border:1px solid #F9AB00;border-radius:8px;padding:12px 16px;margin-bottom:16px;">↻ ${globalSummary.renamedServers} servidor(es) RENOMBRADO(S): el backup existe bajo el nombre nuevo — no son backups faltantes</div>` : ""}
      <table cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr>
          <td width="25%" style="padding:12px 14px;background:#F4F2FA;border-radius:8px 0 0 8px;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Registros</div>
            <div style="font-size:24px;font-weight:700;color:#12023C;margin-top:4px;">${globalSummary.totalEntries}</div>
          </td>
          <td width="25%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Volumen total</div>
            <div style="font-size:24px;font-weight:700;color:#12023C;margin-top:4px;">${formatBytes(globalSummary.totalBytes)}</div>
          </td>
          <td width="25%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Completitud</div>
            <div style="font-size:24px;font-weight:700;color:#1E8E3E;margin-top:4px;">${globalSummary.coveragePct}%</div>
          </td>
          <td width="25%" style="padding:12px 14px;background:#F4F2FA;border-radius:0 8px 8px 0;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Faltantes</div>
            <div style="font-size:24px;font-weight:700;color:#D93025;margin-top:4px;">${globalSummary.missingPct}%</div>
          </td>
        </tr>
      </table>
    </td>
  </tr>

  <tr>
    <td style="background:#ffffff;padding:0 32px 24px;border-left:1px solid #E0DDED;border-right:1px solid #E0DDED;">
      ${renderProviderSection(aws)}
      ${renderProviderSection(huawei)}
    </td>
  </tr>

  ${data.recentRenames.length > 0 ? `
  <tr>
    <td style="background:#ffffff;padding:0 32px 24px;border-left:1px solid #E0DDED;border-right:1px solid #E0DDED;">
      <div style="background:#FDF0DE;border:1px solid #E9AF78;border-radius:8px;padding:12px 16px;">
        <div style="font-size:13px;font-weight:700;color:#12023C;margin-bottom:8px;">↻ Renombres de servidores detectados (últimos 30 días)</div>
        ${data.recentRenames
          .map(
            (r) =>
              `<div style="font-size:12px;font-weight:500;color:#12023C;padding:3px 0;">${esc(r.oldName)} <span style="color:#E152AE;">→</span> ${esc(r.newName)} <span style="font-weight:400;color:#6B6B8D;">· ${esc(r.accountName)}${r.detectedAt ? ` · detectado ${formatBogota(r.detectedAt)}` : ""}</span></div>`,
          )
          .join("")}
      </div>
    </td>
  </tr>` : ""}

  ${brandFooter(esc(dateLabel))}

</table>
</center>
</body>
</html>`;
}

export function generateLogsEmailText(data: LogsInformeData): string {
  const { aws, huawei, globalSummary, dateLabel } = data;

  const lines: string[] = [];
  lines.push("MC Inventory — Informe diario de backups de logs transaccionales (día anterior)");
  lines.push(dateLabel);
  lines.push("");
  lines.push("=== RESUMEN EJECUTIVO ===");
  lines.push(`Registros: ${globalSummary.totalEntries}`);
  lines.push(`Volumen total: ${formatBytes(globalSummary.totalBytes)}`);
  lines.push(`Cobertura: ${globalSummary.coveragePct}%`);
  lines.push(`Faltantes: ${globalSummary.missingPct}%`);
  lines.push(`Cobertura: ${globalSummary.coveredServers}/${globalSummary.expectedServers} servidores (${globalSummary.coveragePct}%)`);
  if (globalSummary.renamedServers > 0) {
    lines.push(`Renombrados: ${globalSummary.renamedServers} (el backup existe bajo el nombre nuevo)`);
  }
  if (globalSummary.missingServers > 0) {
    lines.push(`!!! ${globalSummary.missingServers} SERVIDOR(ES) SIN BACKUP DE LOGS !!!`);
  }
  lines.push("");

  function renderProvider(report: LogsProviderReport) {
    lines.push(`=== ${report.provider.toUpperCase()} ===`);
    lines.push(`Registros: ${report.totalEntries} | Volumen: ${formatBytes(report.totalBytes)} | Completitud: ${report.successRate}%`);
    lines.push("");
    for (const acc of report.accounts) {
      lines.push(`-- ${acc.accountName} (${acc.accountId}) — ${acc.region} --`);
      lines.push(`  Servidores: ${acc.serversTracked} | Completos: ${acc.serversOk}${acc.serversRenamed > 0 ? ` | Renombrados: ${acc.serversRenamed}` : ""} | Sin backup: ${acc.serversMissing} | Cobertura: ${acc.coveragePct}%`);
      lines.push("");
      for (const d of acc.dates) {
        lines.push(`  Fecha ${d.backupDate}: ${d.serversOk}/${d.serversTotal} servidores`);
        for (const s of d.servers) {
          const flag =
            s.coverage === "MISSING" ? "[SIN BACKUP] "
            : s.coverage === "FAILED" ? "[FALLIDO] "
            : s.coverage === "RENAMED" ? `[RENOMBRADO→${s.renamedTo || "?"}] `
            : "";
          lines.push(`    ${flag}${s.serverName} | ${s.bucketName || "—"} | ${s.region} | ${s.status} | ${formatBytes(s.sizeBytes)}`);
        }
      }
      lines.push("");
    }
  }

  renderProvider(aws);
  renderProvider(huawei);

  if (data.recentRenames.length > 0) {
    lines.push("=== RENOMBRES DE SERVIDORES DETECTADOS (ÚLTIMOS 30 DÍAS) ===");
    for (const r of data.recentRenames) {
      lines.push(`  ${r.oldName} → ${r.newName} · ${r.accountName}${r.detectedAt ? ` · detectado ${formatBogota(r.detectedAt)}` : ""}`);
    }
    lines.push("");
  }

  lines.push("—");
  lines.push("UX Technology · MC Inventory");
  lines.push("Informe generado automáticamente");

  return lines.join("\n");
}

export function filterLogsInformeData(data: LogsInformeData, provider: "AWS" | "HUAWEI CLOUD"): LogsInformeData {
  const keep = provider === "AWS" ? data.aws : data.huawei;
  const empty: LogsProviderReport = {
    provider: provider === "AWS" ? "Huawei Cloud" : "AWS",
    totalEntries: 0,
    totalBytes: 0,
    accounts: [],
    completedTotal: 0,
    missingTotal: 0,
    renamedTotal: 0,
    successRate: 0,
    failureRate: 0,
  };
  const aws = provider === "AWS" ? keep : empty;
  const huawei = provider === "HUAWEI CLOUD" ? keep : empty;
  const renamed = keep.accounts.reduce((a, c) => a + c.serversRenamed, 0);
  const covered = keep.accounts.reduce((a, c) => a + c.serversOk, 0) + renamed;
  const expectedCount = keep.accounts.reduce((a, c) => a + c.serversTracked, 0);
  return {
    ...data,
    aws,
    huawei,
    recentRenames: data.recentRenames.filter((r) => (provider === "AWS" ? r.provider === "AWS" : r.provider !== "AWS")),
    globalSummary: {
      totalEntries: keep.totalEntries,
      totalBytes: keep.totalBytes,
      coveragePct: expectedCount ? Math.round((covered / expectedCount) * 100) : 0,
      missingPct: expectedCount ? Math.round((Math.max(0, expectedCount - covered) / expectedCount) * 100) : 0,
      expectedServers: expectedCount,
      coveredServers: covered,
      renamedServers: renamed,
      missingServers: Math.max(0, expectedCount - covered),
    },
  };
}
