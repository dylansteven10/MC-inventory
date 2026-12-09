import { queryAudit } from "@/lib/db/pool";
import {
  accountKey,
  getExpectedDatabases,
  getObsDatabases,
  getPreviousDayBogota,
  type Coverage,
  type DayWindow,
  type ExpectedResource,
} from "./compliance";
import { brandHead, brandHeader, brandFooter } from "./brand";

export type RdsSnapshotDetail = {
  snapshotName: string;
  snapshotId: string;
  snapshotType: string;
  status: string;
  sizeBytes: number | null;
  snapshotCreatedAt: string | null;
  snapshotCompletedAt: string | null;
};

export type RdsInstanceDetail = {
  dbInstanceName: string;
  dbInstanceId: string;
  engine: string;
  region: string;
  totalSnapshots: number;
  lastSnapshot: string | null;
  coverage: Coverage;
  snapshots: RdsSnapshotDetail[];
  matchedViaCluster?: boolean;
  clusterMembers?: number; // expected instances represented by this row (clusters Aurora/DocumentDB)
  dbStatus?: string;
  weekendExempt?: boolean;
  isExpected?: boolean; // true if this instance is in the expected (inventory) list
};

export type RdsAccountDetail = {
  accountId: string;
  accountName: string;
  region: string;
  totalSnapshots: number;
  successfulSnapshots: number;
  failedSnapshots: number;
  inProgressSnapshots: number;
  engines: string[];
  instanceCount: number;
  missingInstances: number;
  coveragePct: number;
  lastSnapshot: string | null;
  instances: RdsInstanceDetail[];
};

export type RdsProviderReport = {
  provider: string;
  totalSnapshots: number;
  totalBytes: number;
  accounts: RdsAccountDetail[];
  successfulTotal: number;
  failedTotal: number;
  inProgressTotal: number;
  successRate: number;
  failureRate: number;
};

/** Base de datos monitoreada vía bucket OBS (no está en el inventario). */
export type ObsDbDetail = {
  name: string;
  resourceId: string;
  coverage: Coverage;
  status: string | null;
  sizeBytes: number | null;
  lastSnapshot: string | null;
  snapshotId: string | null;
};

export type RdsInformeData = {
  generatedAt: string;
  dateLabel: string;
  day: DayWindow;
  aws: RdsProviderReport;
  huawei: RdsProviderReport;
  /** BDs monitoreadas vía bucket OBS (aparte del inventario). */
  obsDatabases: ObsDbDetail[];
  globalSummary: {
    totalAllDatabases: number;
    excludedDatabases: number;
    excludedNames: string[];
    excludedReasons: Record<string, string>;
    excludedAccounts: Record<string, string>;
    excludedWeekend: Array<{ name: string; account: string; reason: string }>;
    excludedPermanent: Array<{ name: string; account: string; reason: string }>;
    expectedDatabases: number;
    coveredDatabases: number;
    missingDatabases: number;
    coveragePct: number;
    totalBytes: number;
  };
};

const STOPPED_STATUSES = new Set(["stopped", "inactive", "unavailable"]);

function isStopped(status?: string): boolean {
  return !!status && STOPPED_STATUSES.has(status.toLowerCase());
}

const OK = new Set(["COMPLETED", "AVAILABLE"]);
const FAILED = new Set(["FAILED", "ERROR"]);
const IN_PROGRESS = new Set(["IN_PROGRESS", "PROTECTING", "CREATING", "COPYING", "RESTORING"]);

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

function formatDateShort(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("es-CO", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function statusColor(status: string): string {
  const s = status.toUpperCase();
  if (OK.has(s)) return "#1E8E3E";
  if (FAILED.has(s)) return "#D93025";
  if (IN_PROGRESS.has(s)) return "#F9AB00";
  return "#561EEA";
}

function statusBg(status: string): string {
  const s = status.toUpperCase();
  if (OK.has(s)) return "#E8F5EE";
  if (FAILED.has(s)) return "#FCEBEA";
  if (IN_PROGRESS.has(s)) return "#FEF3D6";
  return "#F0EBFB";
}

type WindowRdsRow = {
  db_instance_id: string;
  db_instance_name: string;
  engine: string;
  snapshot_id: string;
  snapshot_name: string;
  snapshot_type: string;
  status: string;
  size_bytes: number | null;
  snapshot_created_at: string | null;
  snapshot_completed_at: string | null;
  region: string;
};

function rdsCoverageOf(status: string): Coverage {
  return OK.has(status.toUpperCase()) ? "OK" : "FAILED";
}

function rdsMissingInstance(exp: ExpectedResource, region?: string): RdsInstanceDetail {
  return {
    dbInstanceName: exp.resourceName,
    dbInstanceId: exp.resourceId,
    engine: "",
    region: region || "",
    totalSnapshots: 0,
    lastSnapshot: null,
    coverage: "MISSING",
    snapshots: [],
    dbStatus: exp.dbStatus || undefined,
    isExpected: true,
  };
}

/**
 * Informe de cumplimiento del DÍA ANTERIOR: cruza el inventario (bases de
 * datos esperadas) con los snapshots generados en la ventana de ayer.
 */
export async function generateRdsInformeData(day?: DayWindow): Promise<RdsInformeData> {
  const target = day || getPreviousDayBogota();
  const now = new Date();
  // Solo bases de datos del inventario: el mismo conjunto (y conteo) que
  // muestra el módulo de Bases de Datos. Las BDs monitoreadas vía OBS se
  // reportan aparte (no están en el inventario).
  let expected = await getExpectedDatabases();
  const obsDbs = await getObsDatabases();
  const totalAllDatabases = expected.length;

  // Apply database exceptions (exclude dev/test DBs from compliance counts)
  const { filterExcludedDatabases } = await import("@/lib/email/db-exceptions");
  const { isWeekend } = await import("@/lib/backups/date-utils");
  const targetIsWeekend = isWeekend(target.ymd);
  const { included, excludedNames, excludedReasons, weekendExemptNames, excludedWeekendItems, excludedPermanentItems } = await filterExcludedDatabases(expected, (e) => e.resourceName, targetIsWeekend, (e) => e.accountName, (e) => e.accountId, (e) => e.clusterId || "");
  const excludedCount = excludedNames.length;
  expected = included;
  const weekendExemptSet = new Set(weekendExemptNames.map((n) => n.toLowerCase()));

  const byAccount = new Map<string, { provider: string; accountId: string; accountName: string; region: string; expected: ExpectedResource[] }>();
  for (const exp of expected) {
    const key = accountKey(exp.provider, exp.accountId, exp.region);
    let entry = byAccount.get(key);
    if (!entry) {
      entry = { provider: exp.provider, accountId: exp.accountId, accountName: exp.accountName, region: exp.region || "", expected: [] };
      byAccount.set(key, entry);
    }
    entry.expected.push(exp);
  }

  const windowRes = await queryAudit<WindowRdsRow & { provider: string; account_id: string; account_name: string }>(
    `SELECT provider, account_id, account_name, db_instance_id, db_instance_name, engine, snapshot_id, snapshot_name, snapshot_type, status, size_bytes, snapshot_created_at, snapshot_completed_at, region
     FROM rds_backups
     WHERE snapshot_created_at >= $1 AND snapshot_created_at < $2
     ORDER BY provider, account_id, db_instance_id, snapshot_created_at DESC`,
    [target.startISO, target.endISO],
  );

  const windowByAccount = new Map<string, typeof windowRes.rows>();
  // Filas de BDs monitoreadas vía OBS: se reportan en su propia sección,
  // fuera de los conteos de cumplimiento.
  const obsResourceIds = new Set(obsDbs.map((o) => o.resourceId));
  const obsWindowRows = windowRes.rows.filter((r) => obsResourceIds.has(r.db_instance_id));
  for (const row of windowRes.rows) {
    if (obsResourceIds.has(row.db_instance_id)) continue; // se maneja en la sección OBS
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

  async function buildProviderReport(provider: "AWS" | "HUAWEI CLOUD"): Promise<RdsProviderReport> {
    const providerEntries = [...byAccount.values()].filter((a) => a.provider === provider);

    const accounts = providerEntries.map((acc) => {
      const rows = windowByAccount.get(accountKey(acc.provider, acc.accountId, acc.region)) || [];
      const byInstance = new Map<string, WindowRdsRow[]>();
      for (const r of rows) {
        const list = byInstance.get(r.db_instance_id);
        if (list) list.push(r);
        else byInstance.set(r.db_instance_id, [r]);
      }

      const seen = new Set<string>(); // snapshot-set ids (usedId) already displayed/processed
      const clusterRowShown = new Set<string>(); // clusters that already have a display row
      const instances: RdsInstanceDetail[] = [];
      let ok = 0;
      let failed = 0;
      let missing = 0;
      let bytes = 0;
      const engines = new Set<string>();
      let last: string | null = null;

      const toSnaps = (recs: WindowRdsRow[]): RdsSnapshotDetail[] => {
        // For Huawei RDS, there can be many incremental backups per day.
        // Keep only the latest incremental per instance, plus any full backups.
        const isHuawei = acc.provider === "HUAWEI CLOUD";
        let filtered = recs;
        if (isHuawei) {
          // Group by snapshot_type; for incremental, keep only the latest (first in DESC order)
          const fullBackups = recs.filter((r) => (r.snapshot_type || "").toLowerCase() !== "incremental");
          const incrementalBackups = recs.filter((r) => (r.snapshot_type || "").toLowerCase() === "incremental");
          // Keep only the latest incremental (recs are sorted by snapshot_created_at DESC)
          filtered = [...fullBackups, ...incrementalBackups.slice(0, 1)];
        }
        return filtered.slice(0, 20).map((r) => ({
          snapshotName: r.snapshot_name || r.snapshot_id,
          snapshotId: r.snapshot_id,
          snapshotType: r.snapshot_type || "",
          status: r.status,
          sizeBytes: r.size_bytes !== null && r.size_bytes !== undefined ? Number(r.size_bytes) : null,
          snapshotCreatedAt: r.snapshot_created_at ? new Date(r.snapshot_created_at).toISOString() : null,
          snapshotCompletedAt: r.snapshot_completed_at ? new Date(r.snapshot_completed_at).toISOString() : null,
        }));
      };

      // Resolve the snapshot lookup for every expected instance first — needed to
      // know how many instances each displayed snapshot set covers (cluster badge).
      const resolved = acc.expected.map((exp) => {
        let recs = byInstance.get(exp.resourceId);
        let usedId = exp.resourceId;
        let matchedViaCluster = false;

        if (!recs) {
          // Fallback 1: match by instance name
          const byName = [...byInstance.entries()].find(
            ([, v]) => (v[0].db_instance_name || "").toLowerCase() === exp.resourceName.toLowerCase(),
          );
          if (byName) {
            usedId = byName[0];
            recs = byName[1];
          }
        }

        // Fallback 2: if this instance belongs to a cluster, check for cluster snapshot
        if (!recs && exp.clusterId) {
          const clusterRecs = byInstance.get(exp.clusterId);
          if (clusterRecs) {
            recs = clusterRecs;
            usedId = exp.clusterId;
            matchedViaCluster = true;
          } else {
            // Try cluster name as db_instance_name
            const byClusterName = [...byInstance.entries()].find(
              ([, v]) => (v[0].db_instance_name || "").toLowerCase() === exp.clusterId!.toLowerCase(),
            );
            if (byClusterName) {
              recs = byClusterName[1];
              usedId = byClusterName[0];
              matchedViaCluster = true;
            }
          }
        }

        return { exp, recs, usedId, matchedViaCluster };
      });

      // How many expected instances each snapshot set covers (cluster members share snapshots)
      const recIdMemberCount = new Map<string, number>();
      for (const r of resolved) {
        if (r.recs) recIdMemberCount.set(r.usedId, (recIdMemberCount.get(r.usedId) || 0) + 1);
      }

      for (const { exp, recs, usedId, matchedViaCluster } of resolved) {
        const clusterKey = exp.clusterId ? accountKey(acc.provider, acc.accountId, acc.region) + "||" + exp.clusterId.toLowerCase() : null;

        // DISPLAY: one row per distinct snapshot set. Instances that match the same
        // snapshots (shared cluster backups) are represented by the first row that
        // shows them — the cluster badge counts how many instances that row covers.
        // Instances without any backup always get their own (red) row.
        // METRICS: every expected instance is counted in ok/failed/missing.
        const showRow = !recs || !seen.has(usedId);
        const isClusterRow = !!(clusterKey && showRow && !clusterRowShown.has(clusterKey));
        if (isClusterRow) clusterRowShown.add(clusterKey!);
        const rowName = isClusterRow ? exp.clusterId! : exp.resourceName;
        const rowId = isClusterRow ? exp.clusterId! : exp.resourceId;
        const coveredByRow = recs ? recIdMemberCount.get(usedId) || 1 : 1;
        const rowClusterMembers = isClusterRow && coveredByRow > 1 ? coveredByRow : undefined;

        if (!recs) {
          // Weekend-exempt DBs on weekends: not "missing", just skipped
          if (targetIsWeekend && (weekendExemptSet.has(exp.resourceName.toLowerCase()) || (exp.clusterId && weekendExemptSet.has(exp.clusterId.toLowerCase())))) {
            // Mark as OK with a special note — DB is off on weekends, no backup expected
            ok++;
            instances.push({
              dbInstanceName: rowName,
              dbInstanceId: rowId,
              engine: "",
              region: acc.region,
              totalSnapshots: 0,
              lastSnapshot: null,
              coverage: "OK",
              snapshots: [],
              weekendExempt: true,
              isExpected: true,
              matchedViaCluster: !!exp.clusterId,
              clusterMembers: rowClusterMembers,
            });
          } else {
            missing++;
            instances.push({
              ...rdsMissingInstance(exp, acc.region),
              dbInstanceName: rowName,
              dbInstanceId: rowId,
              matchedViaCluster: !!exp.clusterId,
              clusterMembers: rowClusterMembers,
            });
          }
          continue;
        }
        const firstRecId = !seen.has(usedId);
        seen.add(usedId);
        const cov: Coverage = recs.some((r) => OK.has(r.status.toUpperCase())) ? "OK" : "FAILED";
        const eng = recs[0]?.engine || "";
        if (eng) engines.add(eng);
        if (cov === "OK") {
          ok++;
          // For bytes, count each snapshot set only once (cluster members share it)
          if (firstRecId) {
            const dedupedSnaps = toSnaps(recs);
            const dedupedIds = new Set(dedupedSnaps.map((s) => s.snapshotId));
            bytes += recs.filter((r) => dedupedIds.has(r.snapshot_id)).reduce((a, r) => a + Number(r.size_bytes || 0), 0);
          }
        } else failed++;
        const lastRec = recs[0]?.snapshot_created_at || null;
        if (lastRec && (!last || lastRec > last)) last = lastRec;
        if (showRow) {
          instances.push({
            dbInstanceName: rowName,
            dbInstanceId: rowId,
            engine: eng,
            region: acc.region,
            totalSnapshots: toSnaps(recs).length,
            lastSnapshot: lastRec ? new Date(lastRec).toISOString() : null,
            coverage: cov,
            snapshots: toSnaps(recs),
            matchedViaCluster: matchedViaCluster || !!exp.clusterId,
            dbStatus: exp.dbStatus || undefined,
            isExpected: true,
            clusterMembers: rowClusterMembers,
          });
        }
      }

      for (const [iid, recs] of byInstance) {
        if (seen.has(iid)) continue;
        const cov: Coverage = recs.some((r) => OK.has(r.status.toUpperCase())) ? "OK" : "FAILED";
        const first = recs[0];
        if (cov === "OK") {
          const dedupedSnaps = toSnaps(recs);
          const dedupedIds = new Set(dedupedSnaps.map((s) => s.snapshotId));
          bytes += recs.filter((r) => dedupedIds.has(r.snapshot_id)).reduce((a, r) => a + Number(r.size_bytes || 0), 0);
        }
        if (first.engine) engines.add(first.engine);
        instances.push({
          dbInstanceName: first.db_instance_name || iid,
          dbInstanceId: iid,
          engine: first.engine || "",
          region: acc.region,
          totalSnapshots: toSnaps(recs).length,
          lastSnapshot: first.snapshot_created_at ? new Date(first.snapshot_created_at).toISOString() : null,
          coverage: cov,
          snapshots: toSnaps(recs),
          isExpected: false,
        });
      }

      instances.sort((a, b) => {
        const rank = (c: Coverage) => (c === "MISSING" ? 0 : c === "FAILED" ? 1 : 2);
        return rank(a.coverage) - rank(b.coverage) || a.dbInstanceName.localeCompare(b.dbInstanceName);
      });

      // Count unique instances with backup rows (for "no data" check)
      const uniqueInstancesWithBackup = new Set(rows.map((r) => r.db_instance_id)).size;
      // All expected instances are counted (cluster members included);
      // totalInstances = ok + failed + missing = every DB in the backup plan
      const totalInstances = ok + failed + missing;
      // Per-account indicators: only count expected instances (isExpected !== false)
      // ok = expected instances with coverage OK
      // failed = expected instances with coverage FAILED (backup exists but failed)
      // missing = expected instances with coverage MISSING (no backup at all)
      // "Sin backup" = failed + missing (all non-OK expected instances)
      const sinBackup = failed + missing;

      return {
        accountId: acc.accountId,
        accountName: acc.accountName,
        region: rows[0]?.region || "",
        totalSnapshots: uniqueInstancesWithBackup,
        successfulSnapshots: ok,
        failedSnapshots: failed,
        inProgressSnapshots: 0,
        engines: [...engines],
        instanceCount: totalInstances,
        missingInstances: sinBackup,
        coveragePct: totalInstances ? Math.round((ok / totalInstances) * 100) : 0,
        lastSnapshot: last ? new Date(last).toISOString() : null,
        instances,
      };
    });

    const totalSnapshots = accounts.reduce((a, c) => a + c.totalSnapshots, 0);
    const successfulTotal = accounts.reduce((a, c) => a + c.successfulSnapshots, 0);
    const failedTotal = accounts.reduce((a, c) => a + c.failedSnapshots, 0);
    const inProgressTotal = accounts.reduce((a, c) => a + c.inProgressSnapshots, 0);
    const instanceTotal = accounts.reduce((a, c) => a + c.instanceCount, 0);
    const missingTotal = accounts.reduce((a, c) => a + c.missingInstances, 0);
    const totalBytes = accounts.reduce(
      (a, c) => a + c.instances.filter((i) => i.coverage === "OK").reduce((x, i) => x + i.snapshots.filter((s) => OK.has(s.status.toUpperCase())).reduce((y, s) => y + (s.sizeBytes || 0), 0), 0),
      0,
    );

    return {
      provider: provider === "AWS" ? "AWS" : "Huawei Cloud",
      totalSnapshots,
      totalBytes,
      accounts,
      successfulTotal,
      failedTotal,
      inProgressTotal,
      successRate: instanceTotal ? Math.round((successfulTotal / instanceTotal) * 100) : 0,
      failureRate: instanceTotal ? Math.round((missingTotal / instanceTotal) * 100) : 0,
    };
  }

  const aws = await buildProviderReport("AWS");
  const huawei = await buildProviderReport("HUAWEI CLOUD");

  const expectedDatabases =
    aws.accounts.reduce((a, c) => a + c.instanceCount, 0) + huawei.accounts.reduce((a, c) => a + c.instanceCount, 0);
  const coveredDatabases =
    aws.accounts.reduce((a, c) => a + c.successfulSnapshots, 0) +
    huawei.accounts.reduce((a, c) => a + c.successfulSnapshots, 0);
  const failedDatabases =
    aws.accounts.reduce((a, c) => a + c.missingInstances, 0) +
    huawei.accounts.reduce((a, c) => a + c.missingInstances, 0);
  const globalBytes = aws.totalBytes + huawei.totalBytes;

  // Detalle de BDs monitoreadas vía bucket OBS (aparte del inventario y de
  // los conteos de cumplimiento)
  const obsDatabases: ObsDbDetail[] = obsDbs.map((obs) => {
    const recs = obsWindowRows.filter((r) => r.db_instance_id === obs.resourceId);
    const okRec = recs.find((r) => OK.has(r.status.toUpperCase())) || recs[0] || null;
    return {
      name: obs.resourceName,
      resourceId: obs.resourceId,
      coverage: okRec ? (OK.has(okRec.status.toUpperCase()) ? "OK" : "FAILED") : "MISSING",
      status: okRec ? okRec.status : null,
      sizeBytes: okRec && okRec.size_bytes !== null && okRec.size_bytes !== undefined ? Number(okRec.size_bytes) : null,
      lastSnapshot: okRec && okRec.snapshot_created_at ? new Date(okRec.snapshot_created_at).toISOString() : null,
      snapshotId: okRec ? okRec.snapshot_id : null,
    };
  });

  return {
    generatedAt: now.toISOString(),
    dateLabel: target.label,
    day: target,
    aws,
    huawei,
    obsDatabases,
    globalSummary: {
      totalAllDatabases,
      excludedDatabases: excludedCount,
      excludedNames,
      excludedReasons: Object.fromEntries(excludedReasons),
      excludedAccounts: Object.fromEntries(
        excludedWeekendItems.concat(excludedPermanentItems).map((item) => [item.name, item.account])
      ),
      excludedWeekend: excludedWeekendItems.map((item) => ({
        name: item.name,
        account: item.account,
        reason: item.reason,
      })),
      excludedPermanent: excludedPermanentItems.map((item) => ({
        name: item.name,
        account: item.account,
        reason: item.reason,
      })),
      expectedDatabases,
      coveredDatabases,
      missingDatabases: failedDatabases,
      coveragePct: expectedDatabases ? Math.round((coveredDatabases / expectedDatabases) * 100) : 0,
      totalBytes: globalBytes,
    },
  };
}

function providerGradient(provider: string): string {
  return provider === "AWS" ? "#561EEA" : "#E152AE";
}

function formatDateYMD(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const y = d.toLocaleDateString("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return y.replace(/-/g, "/");
}

function renderProviderSection(report: RdsProviderReport): string {
  const gradient = providerGradient(report.provider);
  const providerLabel = report.provider === "AWS" ? "AWS" : "Huawei Cloud";

  const providerInstances = report.accounts.reduce((a, c) => a + c.instanceCount, 0);
  const providerOk = report.accounts.reduce((a, c) => a + c.successfulSnapshots, 0);

  const accountSections = report.accounts
    .map((acc) => {
      // Build flat rows: one row per snapshot (or one row for MISSING instances)
      const rows: string[] = [];
      for (const inst of acc.instances) {
        if (inst.coverage === "MISSING") {
          const stoppedBadge = isStopped(inst.dbStatus);
          const statusLabel = stoppedBadge ? "Sin backup (db apagada)" : "SIN BACKUP";
          const statusBgColor = stoppedBadge ? "#F9AB00" : "#D93025";
          const rowBg = stoppedBadge ? "background:#FEF3D6;" : "background:#FCEBEA;";
          const textColor = stoppedBadge ? "#8A5A00" : "#A6251E";
          const clusterTag = inst.clusterMembers && inst.clusterMembers > 1 ? ` (${inst.clusterMembers} inst.)` : "";
          rows.push(`<tr style="${rowBg}">
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:12px;font-weight:600;color:${textColor};">${esc(inst.dbInstanceName)}${clusterTag}</td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:${textColor};">—</td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:${textColor};">—</td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:${textColor};">${esc(inst.region)}</td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;"><span style="display:inline-block;padding:2px 8px;border-radius:9999px;font-size:10px;font-weight:700;color:#ffffff;background:${statusBgColor};">${statusLabel}</span></td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:${textColor};">—</td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:${textColor};text-align:right;">—</td>
          </tr>`);
          continue;
        }
        for (const s of inst.snapshots) {
          const sc = statusColor(s.status);
          const sb = statusBg(s.status);
          const clusterBadge = inst.matchedViaCluster ? ` <span style="display:inline-block;padding:1px 5px;border-radius:9999px;font-size:9px;font-weight:600;color:#561EEA;background:#F0EBFB;">cluster${inst.clusterMembers && inst.clusterMembers > 1 ? ` · ${inst.clusterMembers} inst.` : ""}</span>` : "";
          rows.push(`<tr>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:12px;font-weight:500;color:#12023C;">${esc(inst.dbInstanceName)}${clusterBadge}</td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:#6B6B8D;font-family:monospace;">${esc(s.snapshotId)}</td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:#6B6B8D;">${esc(s.snapshotType || "—")}</td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:#6B6B8D;">${esc(inst.region)}</td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;"><span style="display:inline-block;padding:2px 8px;border-radius:9999px;font-size:10px;font-weight:600;color:${sc};background:${sb};">${esc(s.status)}</span></td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:#6B6B8D;white-space:nowrap;">${formatDateYMD(s.snapshotCreatedAt)}</td>
            <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:#6B6B8D;text-align:right;white-space:nowrap;">${s.sizeBytes !== null && s.sizeBytes > 0 ? formatBytes(s.sizeBytes) : "—"}</td>
          </tr>`);
        }
      }

      // Account summary stats (counters include every DB in the plan, cluster members included)
      const totalInstances = acc.instanceCount;
      const exitosos = acc.successfulSnapshots;
      const fallidos = acc.missingInstances;
      const coberturaPct = totalInstances ? Math.round((exitosos / totalInstances) * 100) : 0;

      return `
      <div style="margin-bottom:24px;">
        <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:8px;">
          <tr>
            <td style="font-size:15px;font-weight:700;color:#12023C;">${esc(acc.accountName)}</td>
            <td align="right" style="font-size:11px;color:#6B6B8D;">${esc(acc.accountId)} · ${esc(acc.region)} · Total: ${totalInstances} · Exitosos: ${exitosos} · Fallidos: ${fallidos} · Exitosos/En plan: ${coberturaPct}%</td>
          </tr>
        </table>
        <table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;border:1px solid #E0DDED;border-radius:8px;overflow:hidden;">
          <thead>
            <tr style="background:#561EEA;">
              <th align="left" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Nombre</th>
              <th align="left" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Snapshot</th>
              <th align="left" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Tipo</th>
              <th align="left" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Región</th>
              <th align="left" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Estado</th>
              <th align="left" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Fecha</th>
              <th align="right" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Tamaño</th>
            </tr>
          </thead>
          <tbody>${rows.join("")}</tbody>
        </table>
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
            <span style="font-size:13px;color:rgba(255,255,255,0.8);margin-left:12px;">${report.accounts.length} cuenta(s) · ${formatBytes(report.totalBytes)}</span>
          </td>
          <td align="right">
            <span style="display:inline-block;padding:4px 12px;border-radius:9999px;font-size:12px;font-weight:600;color:#ffffff;background:rgba(255,255,255,0.2);">Exitosos/En plan: ${providerOk}/${providerInstances} (${report.successRate}%)</span>
          </td>
        </tr>
      </table>
    </div>
    <div style="padding:20px;background:#ffffff;border:1px solid #E0DDED;border-top:none;border-radius:0 0 10px 10px;">
      ${accountSections}
    </div>
  </div>`;
}
function renderObsSection(obsDatabases: ObsDbDetail[]): string {
  if (!obsDatabases.length) return "";
  const rows = obsDatabases
    .map((o) => {
      if (o.coverage === "MISSING") {
        return `<tr style="background:#FCEBEA;">
          <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:12px;font-weight:600;color:#A6251E;">${esc(o.name)}</td>
          <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:#A6251E;">—</td>
          <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;"><span style="display:inline-block;padding:2px 8px;border-radius:9999px;font-size:10px;font-weight:700;color:#ffffff;background:#D93025;">SIN BACKUP</span></td>
          <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:#A6251E;">—</td>
          <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:#A6251E;text-align:right;">—</td>
        </tr>`;
      }
      const sc = statusColor(o.status || "");
      const sb = statusBg(o.status || "");
      return `<tr>
        <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:12px;font-weight:500;color:#12023C;">${esc(o.name)}</td>
        <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:#6B6B8D;font-family:monospace;">${esc(o.snapshotId || "—")}</td>
        <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;"><span style="display:inline-block;padding:2px 8px;border-radius:9999px;font-size:10px;font-weight:600;color:${sc};background:${sb};">${esc(o.status || "—")}</span></td>
        <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:#6B6B8D;white-space:nowrap;">${formatDateYMD(o.lastSnapshot)}</td>
        <td style="padding:6px 10px;border-bottom:1px solid #E0DDED;font-size:11px;color:#6B6B8D;text-align:right;white-space:nowrap;">${o.sizeBytes !== null && o.sizeBytes > 0 ? formatBytes(o.sizeBytes) : "—"}</td>
      </tr>`;
    })
    .join("");

  return `
  <div style="margin-bottom:32px;">
    <div style="background:#E152AE;padding:16px 20px;border-radius:10px 10px 0 0;">
      <table cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr>
          <td>
            <span style="font-size:18px;font-weight:700;color:#ffffff;">Bases de datos con backup en OBS</span>
            <span style="font-size:13px;color:rgba(255,255,255,0.8);margin-left:12px;">${obsDatabases.length} BD monitoreada(s)</span>
          </td>
        </tr>
      </table>
    </div>
    <div style="padding:20px;background:#ffffff;border:1px solid #E0DDED;border-top:none;border-radius:0 0 10px 10px;">
      <div style="font-size:11px;color:#6B6B8D;margin-bottom:12px;">BDs respaldadas a un bucket OBS (no son instancias del inventario): se reportan aparte de los conteos de cumplimiento.</div>
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;border:1px solid #E0DDED;border-radius:8px;overflow:hidden;">
        <thead>
          <tr style="background:#E152AE;">
            <th align="left" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Nombre</th>
            <th align="left" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Snapshot</th>
            <th align="left" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Estado</th>
            <th align="left" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Fecha</th>
            <th align="right" style="padding:8px 10px;font-size:10px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Tamaño</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>`;
}

export function generateRdsEmailHtml(data: RdsInformeData): string {
  const { aws, huawei, obsDatabases, globalSummary, dateLabel } = data;
  const obsMissing = obsDatabases.filter((o) => o.coverage !== "OK");

  return `<!DOCTYPE html>
<html lang="es">
<head>
${brandHead(`Informe diario de backups de bases de datos — ${esc(dateLabel)}`)}
</head>
<body style="margin:0;padding:0;background:#F4F2FA;font-family:'Montserrat','Segoe UI',Arial,sans-serif;">
<center style="width:100%;padding:24px 0;">
<table cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:960px;width:100%;margin:0 auto;">

  ${brandHeader("Informe diario de backups de bases de datos", esc(dateLabel))}

  <tr>
    <td style="background:#ffffff;padding:24px 32px;border-left:1px solid #E0DDED;border-right:1px solid #E0DDED;">
      <div style="font-size:16px;font-weight:600;color:#12023C;margin-bottom:6px;">Resumen ejecutivo — día anterior</div>
      <div style="font-size:12px;color:#6B6B8D;margin-bottom:16px;">Backups exitosos: ${globalSummary.coveredDatabases} de ${globalSummary.expectedDatabases} bases de datos en plan de backup (${globalSummary.coveragePct}%)${globalSummary.excludedDatabases > 0 ? ` · Excepciones: ${globalSummary.excludedDatabases} DBs excluidas` : ""}</div>
      ${globalSummary.missingDatabases > 0 ? `<div style="font-size:13px;font-weight:700;color:#ffffff;background:#D93025;border-radius:8px;padding:12px 16px;margin-bottom:16px;">⚠ ${globalSummary.missingDatabases} BASE(S) DE DATOS SIN BACKUP — revisar detalle en rojo</div>` : `<div style="font-size:13px;font-weight:600;color:#1E8E3E;background:#E8F5EE;border:1px solid #A3D9B4;border-radius:8px;padding:12px 16px;margin-bottom:16px;">✓ Todas las bases de datos tienen snapshot del día anterior</div>`}
      ${obsMissing.length > 0 ? `<div style="font-size:12px;font-weight:700;color:#A6251E;background:#FCEBEA;border:1px solid #F0B8B4;border-radius:8px;padding:10px 16px;margin-bottom:16px;">⚠ Backup vía OBS sin respaldo: ${obsMissing.map((o) => esc(o.name)).join(", ")}</div>` : ""}
      <table cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr>
          <td width="17%" style="padding:12px 14px;background:#F4F2FA;border-radius:8px 0 0 0;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Total BDs</div>
            <div style="font-size:24px;font-weight:700;color:#12023C;margin-top:4px;">${globalSummary.totalAllDatabases}</div>
          </td>
          <td width="17%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#F9AB00;text-transform:uppercase;letter-spacing:0.5px;">Excepciones</div>
            <div style="font-size:24px;font-weight:700;color:#F9AB00;margin-top:4px;">${globalSummary.excludedDatabases}</div>
          </td>
          <td width="17%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#561EEA;text-transform:uppercase;letter-spacing:0.5px;">En plan</div>
            <div style="font-size:24px;font-weight:700;color:#561EEA;margin-top:4px;">${globalSummary.expectedDatabases}</div>
          </td>
          <td width="17%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#1E8E3E;text-transform:uppercase;letter-spacing:0.5px;">Exitosos</div>
            <div style="font-size:24px;font-weight:700;color:#1E8E3E;margin-top:4px;">${globalSummary.coveredDatabases}</div>
          </td>
          <td width="16%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#D93025;text-transform:uppercase;letter-spacing:0.5px;">Fallidos</div>
            <div style="font-size:24px;font-weight:700;color:#D93025;margin-top:4px;">${globalSummary.missingDatabases}</div>
          </td>
          <td width="16%" style="padding:12px 14px;background:#F4F2FA;border-radius:0 8px 0 0;">
            <div style="font-size:11px;color:#1E8E3E;text-transform:uppercase;letter-spacing:0.5px;">Exitosos / En plan</div>
            <div style="font-size:24px;font-weight:700;color:#1E8E3E;margin-top:4px;">${globalSummary.coveredDatabases} / ${globalSummary.expectedDatabases}</div>
            <div style="font-size:11px;color:#6B6B8D;margin-top:2px;">${globalSummary.coveragePct}% del plan</div>
          </td>
        </tr>
      </table>
      ${globalSummary.excludedDatabases > 0 ? `<div style="margin-top:12px;padding:10px 14px;background:#FBF3E7;border:1px solid #F3D488;border-radius:8px;font-size:11px;color:#8A5A00;"><div style="font-weight:600;margin-bottom:4px;">Excepciones de bases de datos</div><div style="margin-bottom:8px;font-size:10px;color:#7A5200;">Bases de datos de desarrollo, prueba o temporales que no requieren backup. Se excluyen de los conteos de cumplimiento del informe de Bases de Datos.</div>${globalSummary.excludedWeekend.length > 0 ? `<div style="margin-bottom:6px;"><div style="font-weight:600;margin-bottom:4px;">Excepciones de fin de semana (${globalSummary.excludedWeekend.length}):</div>${globalSummary.excludedWeekend.map(item => `<div style="margin:2px 0;padding:2px 0;">• Cuenta: <strong>${esc(item.account)}</strong> | Base de datos: <strong>${esc(item.name)}</strong> | Motivo: <span style="color:#7A5200;">${esc(item.reason)}</span></div>`).join("")}</div>` : ""}${globalSummary.excludedPermanent.length > 0 ? `<div><div style="font-weight:600;margin-bottom:4px;">Excepciones permanentes (${globalSummary.excludedPermanent.length}):</div>${globalSummary.excludedPermanent.map(item => `<div style="margin:2px 0;padding:2px 0;">• Cuenta: <strong>${esc(item.account)}</strong> | Base de datos: <strong>${esc(item.name)}</strong> | Motivo: <span style="color:#7A5200;">${esc(item.reason)}</span></div>`).join("")}</div>` : ""}</div>` : ""}
      <div style="margin-top:12px;font-size:11px;color:#6B6B8D;">Volumen total: ${formatBytes(globalSummary.totalBytes)}</div>
          </td>
        </tr>
      </table>
    </td>
  </tr>

  <tr>
    <td style="background:#ffffff;padding:0 32px 24px;border-left:1px solid #E0DDED;border-right:1px solid #E0DDED;">
      ${renderProviderSection(aws)}
      ${renderProviderSection(huawei)}
      ${renderObsSection(obsDatabases)}
    </td>
  </tr>

  ${brandFooter(esc(dateLabel))}

</table>
</center>
</body>
</html>`;
}

export function generateRdsEmailText(data: RdsInformeData): string {
  const { aws, huawei, obsDatabases, globalSummary, dateLabel } = data;

  const lines: string[] = [];
  lines.push("MC Inventory — Informe diario de backups de bases de datos (día anterior)");
  lines.push(dateLabel);
  lines.push("");
  lines.push("=== RESUMEN EJECUTIVO ===");
  lines.push(`Total BDs: ${globalSummary.totalAllDatabases}`);
  lines.push(`Excepciones: ${globalSummary.excludedDatabases}${globalSummary.excludedNames.length > 0 ? `\n${globalSummary.excludedNames.map(n => `  - ${n}${globalSummary.excludedReasons[n] ? ` (${globalSummary.excludedReasons[n]})` : ""}`).join("\n")}` : ""}`);
  lines.push(`En plan: ${globalSummary.expectedDatabases}`);
  lines.push(`Exitosos: ${globalSummary.coveredDatabases}`);
  lines.push(`Fallidos: ${globalSummary.missingDatabases}`);
  lines.push(`Exitosos / En plan: ${globalSummary.coveredDatabases}/${globalSummary.expectedDatabases} (${globalSummary.coveragePct}%)`);
  lines.push(`Volumen total: ${formatBytes(globalSummary.totalBytes)}`);
  if (globalSummary.missingDatabases > 0) {
    lines.push(`!!! ${globalSummary.missingDatabases} BASE(S) DE DATOS SIN BACKUP !!!`);
  }
  lines.push("");

  function renderProvider(report: RdsProviderReport) {
    const providerInstances = report.accounts.reduce((a, c) => a + c.instanceCount, 0);
    const providerOk = report.accounts.reduce((a, c) => a + c.successfulSnapshots, 0);
    lines.push(`=== ${report.provider.toUpperCase()} ===`);
    lines.push(`Volumen: ${formatBytes(report.totalBytes)} | Exitosos/En plan: ${providerOk}/${providerInstances} (${report.successRate}%)`);
    lines.push("");
    for (const acc of report.accounts) {
      const totalInstances = acc.instanceCount;
      const exitosos = acc.successfulSnapshots;
      const fallidos = acc.missingInstances;
      const coberturaPct = totalInstances ? Math.round((exitosos / totalInstances) * 100) : 0;
      lines.push(`-- ${acc.accountName} (${acc.accountId}) — ${acc.region} — Total: ${totalInstances} | Exitosos: ${exitosos} | Fallidos: ${fallidos} | Exitosos/En plan: ${coberturaPct}% --`);
      lines.push("");
      lines.push("  Nombre | Snapshot | Tipo | Estado | Fecha | Tamaño");
      lines.push("  " + "-".repeat(100));
      for (const inst of acc.instances) {
        if (inst.coverage === "MISSING") {
          const stoppedTag = isStopped(inst.dbStatus) ? " (db apagada)" : "";
          lines.push(`  ${inst.dbInstanceName} | — | — | ${inst.region} | SIN BACKUP${stoppedTag} | — | —`);
          continue;
        }
        const clusterTag = inst.matchedViaCluster ? ` [cluster${inst.clusterMembers && inst.clusterMembers > 1 ? ` · ${inst.clusterMembers} inst.` : ""}]` : "";
        for (const s of inst.snapshots) {
          const size = s.sizeBytes !== null && s.sizeBytes > 0 ? formatBytes(s.sizeBytes) : "—";
          const date = formatDateYMD(s.snapshotCreatedAt);
          lines.push(`  ${inst.dbInstanceName}${clusterTag} | ${s.snapshotId} | ${s.snapshotType || "—"} | ${inst.region} | ${s.status} | ${date} | ${size}`);
        }
      }
      lines.push("");
    }
  }

  renderProvider(aws);
  renderProvider(huawei);

  if (obsDatabases.length > 0) {
    lines.push("");
    lines.push("=== BASES DE DATOS CON BACKUP EN OBS ===");
    lines.push("(BDs respaldadas a bucket OBS, no estan en el inventario; fuera de los conteos de cumplimiento)");
    for (const o of obsDatabases) {
      if (o.coverage === "MISSING") {
        lines.push(`  ${o.name} | SIN BACKUP`);
      } else {
        const size = o.sizeBytes !== null && o.sizeBytes > 0 ? formatBytes(o.sizeBytes) : "—";
        lines.push(`  ${o.name} | ${o.snapshotId || "—"} | ${o.status || "—"} | ${formatDateYMD(o.lastSnapshot)} | ${size}`);
      }
    }
    const obsMiss = obsDatabases.filter((o) => o.coverage !== "OK");
    if (obsMiss.length > 0) {
      lines.push(`!!! Backup vía OBS sin respaldo: ${obsMiss.map((o) => o.name).join(", ")} !!!`);
    }
  }

  lines.push("—");
  lines.push("UX Technology · MC Inventory");
  lines.push("Informe generado automáticamente");

  return lines.join("\n");
}

export function filterRdsInformeData(data: RdsInformeData, provider: "AWS" | "HUAWEI CLOUD"): RdsInformeData {
  const keep = provider === "AWS" ? data.aws : data.huawei;
  const empty: RdsProviderReport = {
    provider: provider === "AWS" ? "Huawei Cloud" : "AWS",
    totalSnapshots: 0,
    totalBytes: 0,
    accounts: [],
    successfulTotal: 0,
    failedTotal: 0,
    inProgressTotal: 0,
    successRate: 0,
    failureRate: 0,
  };
  const aws = provider === "AWS" ? keep : empty;
  const huawei = provider === "HUAWEI CLOUD" ? keep : empty;
  const covered = keep.accounts.reduce((a, c) => a + c.successfulSnapshots, 0);
  const expectedCount = keep.accounts.reduce((a, c) => a + c.instanceCount, 0);
  const failedCount = keep.accounts.reduce((a, c) => a + c.missingInstances, 0);
  return {
    ...data,
    aws,
    huawei,
    obsDatabases: provider === "HUAWEI CLOUD" ? data.obsDatabases : [],
    globalSummary: {
      totalAllDatabases: expectedCount + data.globalSummary.excludedDatabases,
      excludedDatabases: data.globalSummary.excludedDatabases,
      excludedNames: data.globalSummary.excludedNames,
      excludedReasons: data.globalSummary.excludedReasons,
      excludedAccounts: data.globalSummary.excludedAccounts,
      excludedWeekend: data.globalSummary.excludedWeekend,
      excludedPermanent: data.globalSummary.excludedPermanent,
      expectedDatabases: expectedCount,
      coveredDatabases: covered,
      missingDatabases: failedCount,
      coveragePct: expectedCount ? Math.round((covered / expectedCount) * 100) : 0,
      totalBytes: keep.totalBytes,
    },
  };
}
