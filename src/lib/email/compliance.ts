import { queryAudit } from "@/lib/db/pool";
import type { InventoryItem } from "@/types/inventory";
import { readInventoryCache } from "@/lib/inventory/cache";

export type DayWindow = {
  /** YYYYMMDD en America/Bogota (el "día anterior"). */
  ymd: string;
  /** Inicio del día anterior en ISO (00:00 Bogotá = 05:00Z). */
  startISO: string;
  /** Fin del día anterior en ISO (= inicio de hoy Bogotá). */
  endISO: string;
  /** Etiqueta legible, ej. "6 de octubre de 2026". */
  label: string;
};

export type Coverage = "OK" | "FAILED" | "MISSING" | "RENAMED";

export type ExpectedResource = {
  provider: string;
  accountId: string;
  accountName: string;
  region: string;
  resourceId: string;
  resourceName: string;
  clusterId?: string;
  dbStatus?: string;
};

export type ExpectedLogServer = {
  provider: string;
  accountId: string;
  accountName: string;
  region: string;
  serverName: string;
  bucketName: string;
  manual: boolean;
};

export type LogServerRename = {
  provider: string;
  accountId: string;
  accountName: string;
  oldName: string;
  newName: string;
  detectedAt?: string | null;
};

/** Renombres persistentes de servidores de logs (nombre viejo → nombre nuevo). */
export async function getLogServerRenames(): Promise<LogServerRename[]> {
  try {
    const res = await queryAudit(
      `SELECT provider, account_id, account_name, old_name, new_name, detected_at
       FROM log_server_renames
       ORDER BY detected_at DESC`,
    );
    return res.rows.map((r: any) => ({
      provider: r.provider as string,
      accountId: r.account_id as string,
      accountName: (r.account_name as string) || "N/A",
      oldName: r.old_name as string,
      newName: r.new_name as string,
      detectedAt: r.detected_at instanceof Date ? r.detected_at.toISOString() : r.detected_at ? String(r.detected_at) : null,
    }));
  } catch {
    return []; // Tabla aún no migrada.
  }
}

/** Persiste renombres detectados (idempotente: ignora los ya registrados). */
export async function recordLogServerRenames(renames: LogServerRename[]): Promise<void> {
  if (!renames.length) return;
  try {
    for (const r of renames) {
      await queryAudit(
        `INSERT INTO log_server_renames (provider, account_id, account_name, old_name, new_name)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (provider, account_id, old_name) DO NOTHING`,
        [r.provider, r.accountId, r.accountName || "N/A", r.oldName, r.newName],
      );
    }
  } catch {
    // Tabla aún no migrada: el informe sigue funcionando, solo no persiste.
  }
}

/** Día anterior en America/Bogota. */
export function getPreviousDayBogota(now: Date = new Date()): DayWindow {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = fmt.formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || "";
  const y = Number(get("year"));
  const m = Number(get("month"));
  const d = Number(get("day"));
  // Mediodía UTC del día actual en Bogotá (evita bordes por DST; Colombia es UTC-5 fijo).
  const todayNoonUTC = Date.UTC(y, m - 1, d, 12, 0, 0);
  const prevNoonUTC = todayNoonUTC - 24 * 60 * 60 * 1000;
  const prev = new Date(prevNoonUTC);
  const py = prev.getUTCFullYear();
  const pm = String(prev.getUTCMonth() + 1).padStart(2, "0");
  const pd = String(prev.getUTCDate()).padStart(2, "0");
  const ymd = `${py}${pm}${pd}`;
  const startISO = `${py}-${pm}-${pd}T05:00:00.000Z`;
  const endD = new Date(prevNoonUTC + 24 * 60 * 60 * 1000);
  const ey = endD.getUTCFullYear();
  const em = String(endD.getUTCMonth() + 1).padStart(2, "0");
  const ed = String(endD.getUTCDate()).padStart(2, "0");
  const endISO = `${ey}-${em}-${ed}T05:00:00.000Z`;
  const label = prev.toLocaleDateString("es-CO", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  return { ymd, startISO, endISO, label };
}

/** Hace 2 días (antier) en America/Bogota. Usado para el informe de logs transaccionales. */
export function getTwoDaysAgoBogota(now: Date = new Date()): DayWindow {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = fmt.formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || "";
  const y = Number(get("year"));
  const m = Number(get("month"));
  const d = Number(get("day"));
  // Mediodía UTC del día actual en Bogotá, menos 48h = antier.
  const todayNoonUTC = Date.UTC(y, m - 1, d, 12, 0, 0);
  const prevNoonUTC = todayNoonUTC - 2 * 24 * 60 * 60 * 1000;
  const prev = new Date(prevNoonUTC);
  const py = prev.getUTCFullYear();
  const pm = String(prev.getUTCMonth() + 1).padStart(2, "0");
  const pd = String(prev.getUTCDate()).padStart(2, "0");
  const ymd = `${py}${pm}${pd}`;
  const startISO = `${py}-${pm}-${pd}T05:00:00.000Z`;
  const endD = new Date(prevNoonUTC + 24 * 60 * 60 * 1000);
  const ey = endD.getUTCFullYear();
  const em = String(endD.getUTCMonth() + 1).padStart(2, "0");
  const ed = String(endD.getUTCDate()).padStart(2, "0");
  const endISO = `${ey}-${em}-${ed}T05:00:00.000Z`;
  const label = prev.toLocaleDateString("es-CO", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  return { ymd, startISO, endISO, label };
}

function asItems(cached: any): InventoryItem[] {
  if (!cached) return [];
  if (Array.isArray(cached)) return cached;
  if (Array.isArray(cached.data)) return cached.data;
  return [];
}

/** Lee el inventario cacheado (lo que muestran los módulos). */
export async function getInventoryItems(): Promise<InventoryItem[]> {
  try {
    return asItems(readInventoryCache());
  } catch {
    return [];
  }
}

export function isServerItem(item: InventoryItem): boolean {
  return (
    (item.provider === "AWS" && item.service === "EC2") ||
    (item.provider === "HUAWEI CLOUD" && item.service === "ECS")
  );
}

export function isDatabaseItem(item: InventoryItem): boolean {
  if (item.provider === "AWS") {
    return item.service === "RDS" || item.service === "Aurora" || item.service === "DocumentDB" || item.service === "ElastiCache";
  }
  if (item.provider === "HUAWEI CLOUD") {
    return item.service === "RDS" || item.service === "DDS";
  }
  return false;
}

function toExpected(item: InventoryItem): ExpectedResource {
  return {
    provider: item.provider || "",
    accountId: item.accountId || "",
    accountName: item.accountName || "N/A",
    region: item.region || "",
    resourceId: item.id || "",
    resourceName: item.name || item.id || "",
    clusterId: item.clusterId || undefined,
    dbStatus: item.status || undefined,
  };
}

/** Todos los servidores que DEBEN tener backup (del inventario). */
export async function getExpectedServers(items?: InventoryItem[]): Promise<ExpectedResource[]> {
  const list = items || (await getInventoryItems());
  return list.filter(isServerItem).map(toExpected);
}

/** Todas las bases de datos del inventario que DEBEN tener backup.
 *  Es el mismo conjunto que muestra el módulo de Bases de Datos. */
export async function getExpectedDatabases(items?: InventoryItem[]): Promise<ExpectedResource[]> {
  const list = items || (await getInventoryItems());
  return list.filter(isDatabaseItem).map(toExpected);
}

/** Bases de datos monitoreadas vía backups en buckets OBS.
 *  NO están en el inventario (no son instancias RDS): se reportan
 *  en el informe de bases de datos en una sección aparte, fuera de
 *  los conteos de cumplimiento. */
export async function getObsDatabases(): Promise<ExpectedResource[]> {
  return [
    {
      provider: "HUAWEI CLOUD",
      accountId: "",
      accountName: "OBS",
      region: "la-north-2",
      resourceId: "obs-femfuturo",
      resourceName: "Femfuturo",
    },
  ];
}

function normKey(parts: Array<string | undefined | null>): string {
  return parts.map((p) => (p || "").trim()).join("||");
}

export function accountKey(provider?: string | null, accountId?: string | null, region?: string | null): string {
  return normKey([provider, accountId, region]);
}

/**
 * Roster de servidores con backup de logs esperado:
 * UNION de la tabla manual (activa) + los vistos históricamente.
 *
 * Los renombres persistentes (log_server_renames) se aplican al roster:
 * el nombre viejo histórico se omite (el nuevo ya está por sí mismo) y
 * la expectativa manual se reescribe al nombre nuevo (es el mismo servidor).
 */
export async function getExpectedLogServers(): Promise<ExpectedLogServer[]> {
  const map = new Map<string, ExpectedLogServer>();

  try {
    const manual = await queryAudit(
      `SELECT provider, account_id, account_name, server_name, bucket_name
       FROM log_expected_servers WHERE active = true`,
    );
    for (const r of manual.rows) {
      const key = normKey([r.provider, r.account_id, String(r.server_name).toLowerCase()]);
      map.set(key, {
        provider: r.provider,
        accountId: r.account_id,
        accountName: r.account_name || "N/A",
        region: "",
        serverName: r.server_name,
        bucketName: r.bucket_name || "",
        manual: true,
      });
    }
  } catch {
    // Tabla aún no migrada: se sigue solo con el historial.
  }

  try {
    const hist = await queryAudit(
      `SELECT DISTINCT provider, account_id, account_name, region, server_name, bucket_name
       FROM log_backups WHERE server_name <> '(sin carpetas)'`,
    );
    for (const r of hist.rows) {
      const key = normKey([r.provider, r.account_id, String(r.server_name).toLowerCase()]);
      if (!map.has(key)) {
        map.set(key, {
          provider: r.provider,
          accountId: r.account_id,
          accountName: r.account_name || "N/A",
          region: r.region || "",
          serverName: r.server_name,
          bucketName: r.bucket_name || "",
          manual: false,
        });
      } else {
        // Fill region for manual entries from historical data
        const existing = map.get(key)!;
        if (!existing.region && r.region) existing.region = r.region;
      }
    }
  } catch {
    // Sin historial: roster solo manual.
  }

  // Renombres conocidos: el nombre viejo ya no se espera por sí mismo.
  try {
    const renames = await getLogServerRenames();
    for (const rn of renames) {
      const oldKey = normKey([rn.provider, rn.accountId, rn.oldName.toLowerCase()]);
      const existing = map.get(oldKey);
      if (!existing) continue;
      map.delete(oldKey);
      if (existing.manual) {
        // Expectativa manual: el servidor es el mismo, ahora se llama newName.
        const newKey = normKey([rn.provider, rn.accountId, rn.newName.toLowerCase()]);
        if (!map.has(newKey)) {
          map.set(newKey, { ...existing, serverName: rn.newName });
        }
      }
      // Histórico: el nombre nuevo ya está en el roster por sí mismo.
    }
  } catch {
    // Sin tabla de renombres: roster sin filtrar.
  }

  return [...map.values()].sort((a, b) =>
    `${a.provider}${a.accountName}${a.serverName}`.localeCompare(`${b.provider}${b.accountName}${b.serverName}`),
  );
}

export async function listExpectedLogServers(): Promise<Array<ExpectedLogServer & { id: string; active: boolean }>> {
  const res = await queryAudit(
    `SELECT id, provider, account_id, account_name, server_name, bucket_name, active
     FROM log_expected_servers ORDER BY provider, account_name, server_name`,
  );
  return res.rows.map((r) => ({
    id: r.id,
    provider: r.provider,
    accountId: r.account_id,
    accountName: r.account_name || "N/A",
    region: "",
    serverName: r.server_name,
    bucketName: r.bucket_name || "",
    manual: true,
    active: !!r.active,
  }));
}

export async function addExpectedLogServer(
  input: { provider: string; accountId: string; accountName?: string; serverName: string; bucketName?: string; createdBy?: string },
): Promise<void> {
  const provider = input.provider === "HUAWEI CLOUD" ? "HUAWEI CLOUD" : "AWS";
  const serverName = input.serverName.trim();
  if (!serverName) throw new Error("serverName requerido");
  if (!input.accountId.trim()) throw new Error("accountId requerido");
  await queryAudit(
    `INSERT INTO log_expected_servers (provider, account_id, account_name, server_name, bucket_name, active, created_by)
     VALUES ($1, $2, $3, $4, $5, true, $6)
     ON CONFLICT (provider, account_id, server_name)
     DO UPDATE SET active = true, account_name = EXCLUDED.account_name, bucket_name = EXCLUDED.bucket_name`,
    [provider, input.accountId.trim(), (input.accountName || "N/A").trim(), serverName, (input.bucketName || "").trim(), input.createdBy || null],
  );
}

export async function removeExpectedLogServer(id: string): Promise<void> {
  await queryAudit(`DELETE FROM log_expected_servers WHERE id = $1`, [id]);
}
