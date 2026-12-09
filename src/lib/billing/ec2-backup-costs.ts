import {
  CostExplorerClient,
  GetCostAndUsageCommand,
} from "@aws-sdk/client-cost-explorer";

import {
  EC2Client,
  DescribeSnapshotsCommand,
} from "@aws-sdk/client-ec2";

import {
  Ec2BackupCostResult,
  Ec2BackupCostRow,
  ExplorerGranularity,
  ExplorerGroupPoint,
} from "@/types/billing";

import {
  getUniqueAWSAccounts,
} from "@/lib/aws/accounts";

import {
  classifyAWSAccounts,
  filterSnapshotUsageTypes,
  getExplorerFacets,
} from "@/lib/billing/explorer";

import {
  readInventoryCache,
} from "@/lib/inventory/cache";

/*
  Costo de backups EC2 por instancia.

  El costo de un backup de AWS Backup (AMI + snapshots EBS) aparece en CE
  como EBS:SnapshotUsage (servicio "EC2 - Other") atribuido al snapshot
  (snap-xxx), no a la instancia. Ninguna cuenta tiene datos a nivel de
  recurso activados, así que este módulo reconstruye la atribución:

    1. CE (vista del payer de la organización): total diario por cuenta
       vinculada × región × usage type (snapshots EBS).
    2. DescribeSnapshots por cuenta con credenciales: snapshots actuales
       con GB, fecha y mapeo a la instancia origen (tag
       aws:backup:source-resource o "Created by CreateImage(i-xxx)...").
    3. El costo diario de CE se reparte exactamente proporcional a los GB
       de cada instancia ese día (el precio por GB es uniforme por región).

  Coherencia: Σ(instancias) + sin-instancia + cuentas sin credenciales +
  otros conceptos (copy/fast restore) + sin mapear (eliminados) = total CE.
*/

const CE_REGION = "us-east-1";
const CACHE_TTL = 10 * 60 * 1000;
const cache = new Map<string, { ts: number; value: Ec2BackupCostResult }>();

type SnapshotInfo = {
  snapshotId: string;
  instanceId: string | null;
  gb: number;
  startTime: Date;
  tier: string;
};

export type { SnapshotInfo };

type DayTotals = {
  date: string;
  linkedAccount: string;
  region: string;
  primary: number;
  archive: number;
  other: number;
};

/* i-xxx a partir del tag aws:backup:source-resource ("i-xxx:UUID") o de la
   descripción "Created by CreateImage(i-xxx) for ami-yyy" */
export function extractInstanceIdFromSnapshot(
  tags: { Key?: string; Value?: string }[],
  description: string,
): string | null {
  for (const tag of tags || []) {
    if (tag.Key === "aws:backup:source-resource" && tag.Value) {
      const instanceId = tag.Value.split(":")[0];
      if (/^i-[0-9a-f]+$/i.test(instanceId)) return instanceId;
    }
  }
  const match = /CreateImage\((i-[0-9a-f]+)\)/i.exec(description || "");
  if (match) return match[1];
  return null;
}

function buildInstanceNameIndex() {
  const names = new Map<string, string>();
  try {
    const raw = readInventoryCache();
    const items: any[] = Array.isArray(raw)
      ? raw
      : (raw?.data || raw?.inventory || []);
    for (const item of items) {
      if (item?.service === "EC2" && item?.id && item?.name && !names.has(item.id)) {
        names.set(item.id, item.name);
      }
    }
  } catch {
    /* sin inventario: se usa el ID como nombre */
  }
  return names;
}

async function listAccountSnapshots(
  account: { id: string; accessKeyId: string; secretAccessKey: string },
  regions: string[],
): Promise<Map<string, SnapshotInfo[]>> {
  const byRegion = new Map<string, SnapshotInfo[]>();

  await Promise.allSettled(
    (regions.length > 0 ? regions : ["us-east-1"]).map(async (region) => {
      const ec2 = new EC2Client({
        region,
        credentials: {
          accessKeyId: account.accessKeyId,
          secretAccessKey: account.secretAccessKey,
        },
      });

      const snapshots: SnapshotInfo[] = [];
      let token: string | undefined;
      let pages = 0;

      do {
        const response = await ec2.send(new DescribeSnapshotsCommand({
          OwnerIds: ["self"],
          MaxResults: 1000,
          NextToken: token,
        }));
        token = response.NextToken;
        pages++;

        for (const s of response.Snapshots || []) {
          snapshots.push({
            snapshotId: s.SnapshotId || "",
            instanceId: extractInstanceIdFromSnapshot(s.Tags || [], s.Description || ""),
            gb: Number(s.VolumeSize || 0),
            startTime: s.StartTime ? new Date(s.StartTime) : new Date(0),
            tier: s.StorageTier || "standard",
          });
        }
      } while (token && pages < 20);

      byRegion.set(region, snapshots);
    }),
  );

  return byRegion;
}

/*
  Totales CE diarios de snapshots EBS desde la vista del payer.

  GetCostAndUsage admite MÁXIMO 2 dimensiones de agrupación, así que se
  hacen 3 consultas en paralelo (cada una con 2 grupos):

    A. conceptos principales (…EBS:SnapshotUsage) → LINKED_ACCOUNT + REGION
    B. archive tier → LINKED_ACCOUNT + REGION
    C. otros conceptos (copy / fast restore) → LINKED_ACCOUNT + USAGE_TYPE
*/
type CeTotals = {
  /** key: linkedAccount|region|date */
  byRegionDay: Map<string, DayTotals>;
  /** key: linkedAccount|date */
  otherByDay: Map<string, number>;
};

async function runSnapshotQuery(
  account: { accessKeyId: string; secretAccessKey: string },
  usageTypes: string[],
  groupKeys: string[],
  start: string,
  end: string,
): Promise<{ keys: string[]; date: string; amount: number }[]> {
  if (usageTypes.length === 0) return [];

  const client = new CostExplorerClient({
    region: CE_REGION,
    credentials: {
      accessKeyId: account.accessKeyId,
      secretAccessKey: account.secretAccessKey,
    },
  });

  const rows: { keys: string[]; date: string; amount: number }[] = [];
  let token: string | undefined;
  let pages = 0;

  do {
    const response = await client.send(new GetCostAndUsageCommand({
      TimePeriod: { Start: start, End: end },
      Granularity: "DAILY",
      Metrics: ["UnblendedCost"],
      Filter: {
        And: [
          { Dimensions: { Key: "SERVICE", Values: ["EC2 - Other"] } },
          { Dimensions: { Key: "USAGE_TYPE", Values: usageTypes } },
        ],
      },
      GroupBy: groupKeys.map((key) => ({ Type: "DIMENSION" as const, Key: key })),
      NextPageToken: token,
    }));
    token = response.NextPageToken;
    pages++;

    for (const period of response.ResultsByTime || []) {
      const date = period.TimePeriod?.Start || "";
      for (const group of period.Groups || []) {
        const amount = Number(group.Metrics?.UnblendedCost?.Amount || 0);
        if (amount === 0) continue;
        rows.push({ keys: group.Keys || [], date, amount });
      }
    }
  } while (token && pages < 20);

  return rows;
}

async function getCeTotals(
  account: { name: string; id: string; accessKeyId: string; secretAccessKey: string },
  start: string,
  end: string,
): Promise<CeTotals> {
  const byRegionDay = new Map<string, DayTotals>();
  const otherByDay = new Map<string, number>();

  const facets = await getExplorerFacets({
    dimension: "USAGE_TYPE",
    start,
    end,
    services: ["EC2 - Other"],
  });
  const allTypes = filterSnapshotUsageTypes(facets.values.map((v) => v.value));
  if (allTypes.length === 0) {
    return { byRegionDay, otherByDay };
  }

  const primaryTypes = allTypes.filter((u) => /EBS:SnapshotUsage$/i.test(u));
  const archiveTypes = allTypes.filter((u) => /Archive/i.test(u));
  const otherTypes = allTypes.filter(
    (u) => !primaryTypes.includes(u) && !archiveTypes.includes(u),
  );

  const [primaryRows, archiveRows, otherRows] = await Promise.all([
    runSnapshotQuery(account, primaryTypes, ["LINKED_ACCOUNT", "REGION"], start, end),
    runSnapshotQuery(account, archiveTypes, ["LINKED_ACCOUNT", "REGION"], start, end),
    runSnapshotQuery(account, otherTypes, ["LINKED_ACCOUNT", "USAGE_TYPE"], start, end),
  ]);

  for (const row of primaryRows) {
    const [linkedAccount, region] = row.keys;
    const key = `${linkedAccount}|${region}|${row.date}`;
    if (!byRegionDay.has(key)) {
      byRegionDay.set(key, {
        date: row.date, linkedAccount, region,
        primary: 0, archive: 0, other: 0,
      });
    }
    byRegionDay.get(key)!.primary += row.amount;
  }

  for (const row of archiveRows) {
    const [linkedAccount, region] = row.keys;
    const key = `${linkedAccount}|${region}|${row.date}`;
    if (!byRegionDay.has(key)) {
      byRegionDay.set(key, {
        date: row.date, linkedAccount, region,
        primary: 0, archive: 0, other: 0,
      });
    }
    byRegionDay.get(key)!.archive += row.amount;
  }

  for (const row of otherRows) {
    const [linkedAccount] = row.keys;
    const key = `${linkedAccount}|${row.date}`;
    otherByDay.set(key, (otherByDay.get(key) || 0) + row.amount);
  }

  return { byRegionDay, otherByDay };
}

/*
  Reparte el costo CE de un día entre las instancias proporcional a los GB
  de sus snapshots existentes ese día. El precio por GB es uniforme por
  región, así que la suma de asignaciones es EXACTAMENTE el total CE del
  día (los snapshots eliminados o montos negativos quedan en "unmapped").
*/
export function allocateBucket(
  amount: number,
  snapshots: SnapshotInfo[],
  date: string,
): { byInstance: Map<string, number>; unmapped: number } {
  const byInstance = new Map<string, number>();
  if (amount === 0) return { byInstance, unmapped: 0 };

  const endOfDay = new Date(`${date}T23:59:59Z`).getTime();
  const gbByInstance = new Map<string, number>();
  let gbAll = 0;

  for (const s of snapshots) {
    if (s.startTime.getTime() > endOfDay) continue;
    const key = s.instanceId || "__null__";
    gbByInstance.set(key, (gbByInstance.get(key) || 0) + s.gb);
    gbAll += s.gb;
  }

  if (gbAll <= 0 || amount < 0) return { byInstance, unmapped: amount };

  for (const [key, gb] of gbByInstance) {
    byInstance.set(key, amount * (gb / gbAll));
  }
  return { byInstance, unmapped: 0 };
}

function daysBetween(start: string, end: string) {
  const days: string[] = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  const limit = new Date(`${end}T00:00:00Z`);
  while (cursor <= limit) {
    days.push(cursor.toISOString().split("T")[0]);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

export function aggregateByGranularity(
  points: ExplorerGroupPoint[],
  granularity: ExplorerGranularity,
): ExplorerGroupPoint[] {
  if (granularity === "DAILY") return points;
  const byMonth = new Map<string, number>();
  for (const p of points) {
    const month = p.date.slice(0, 7);
    byMonth.set(month, (byMonth.get(month) || 0) + p.cost);
  }
  return [...byMonth.entries()]
    .map(([month, cost]) => ({ date: month, cost: Number(cost.toFixed(4)) }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

export async function getEc2BackupCosts(params: {
  start: string;
  end: string;
  granularity: ExplorerGranularity;
  accounts?: string[];
}): Promise<Ec2BackupCostResult> {
  const cacheKey = JSON.stringify(params);
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.ts < CACHE_TTL) {
    return { ...hit.value, cached: true };
  }

  const started = Date.now();
  const classification = await classifyAWSAccounts();
  const accountNames = classification.accountNames;

  /*
    Cuentas a consultar en CE: payers + standalone (los miembros ya vienen
    en la vista del payer). Filtro opcional por linked account.
  */
  const linkedFilter = params.accounts?.length ? new Set(params.accounts) : null;
  const queryAccounts = classification.queryAccounts;

  /* todas las cuentas con credenciales (para DescribeSnapshots) */
  const credAccounts = getUniqueAWSAccounts();

  const instanceNames = buildInstanceNameIndex();
  const warnings: string[] = [];
  let failed = 0;

  const days = daysBetween(params.start, params.end);

  type RowAccum = {
    instanceId: string;
    accountId: string;
    accountName: string;
    region: string;
    snapshotCount: number;
    gb: number;
    byDay: Map<string, number>;
  };
  const rows = new Map<string, RowAccum>();
  let ceTotal = 0;
  let otherConcepts = 0;
  let unmapped = 0;
  let credits = 0;

  const ceOutcomes = await Promise.allSettled(
    queryAccounts.map((account) => getCeTotals(account, params.start, params.end)),
  );

  /*
    Regiones a describir por cuenta: las configuradas en el inventario MÁS
    las regiones donde CE reporta costo de snapshots (copias cross-region
    de AWS Backup pueden estar fuera de las regiones configuradas).
  */
  const neededRegions = new Map<string, Set<string>>();
  for (const account of credAccounts) {
    neededRegions.set(
      account.id,
      new Set(account.regions?.length ? account.regions : ["us-east-1"]),
    );
  }
  for (const outcome of ceOutcomes) {
    if (outcome.status !== "fulfilled") continue;
    for (const dayTotals of outcome.value.byRegionDay.values()) {
      const set = neededRegions.get(dayTotals.linkedAccount);
      if (set) set.add(dayTotals.region);
    }
  }

  const snapOutcomes = await Promise.allSettled(
    credAccounts.map((account) =>
      listAccountSnapshots(account, [...(neededRegions.get(account.id) || [])]),
    ),
  );

  /* snapshots por (cuenta con credenciales, región) */
  const snapshotsByAccount = new Map<string, Map<string, SnapshotInfo[]>>();
  snapOutcomes.forEach((outcome, i) => {
    if (outcome.status === "fulfilled") {
      snapshotsByAccount.set(credAccounts[i].id, outcome.value);
    } else {
      warnings.push(`DescribeSnapshots ${credAccounts[i].name}: ${String((outcome.reason as Error)?.name || outcome.reason)}`);
    }
  });

  const upsertRow = (
    instanceId: string | null,
    linkedAccount: string,
    region: string,
  ): RowAccum => {
    const rowKey = `${instanceId || "sin-instancia"}|${linkedAccount}|${region}`;
    if (!rows.has(rowKey)) {
      rows.set(rowKey, {
        instanceId: instanceId || "sin-instancia",
        accountId: linkedAccount,
        accountName: accountNames[linkedAccount] || linkedAccount,
        region,
        snapshotCount: 0,
        gb: 0,
        byDay: new Map(),
      });
    }
    return rows.get(rowKey)!;
  };

  ceOutcomes.forEach((outcome, i) => {
    const queryAccount = queryAccounts[i];
    if (outcome.status !== "fulfilled") {
      failed++;
      warnings.push(`CE ${queryAccount.name}: ${String((outcome.reason as Error)?.name || outcome.reason)}`);
      return;
    }

    const { byRegionDay, otherByDay } = outcome.value;

    for (const dayTotals of byRegionDay.values()) {
      const { linkedAccount, region, date } = dayTotals;

      /* filtro por cuentas seleccionadas en la UI (antes de acumular totales) */
      if (linkedFilter && !linkedFilter.has(linkedAccount)) continue;

      ceTotal += dayTotals.primary + dayTotals.archive;
      const accountSnapshots = snapshotsByAccount.get(linkedAccount);

      if (!accountSnapshots) {
        /*
          Cuenta vinculada SIN credenciales en el inventario (p. ej. cuentas
          de la organización que no gestionamos): su costo se reporta como
          fila propia para mantener la coherencia con el total CE.
        */
        const row = upsertRow("sin-credenciales", linkedAccount, region);
        row.byDay.set(date, (row.byDay.get(date) || 0) + dayTotals.primary + dayTotals.archive);
        continue;
      }

      const regionSnapshots = accountSnapshots.get(region) || [];
      const standard = regionSnapshots.filter((s) => s.tier === "standard");
      const archive = regionSnapshots.filter((s) => s.tier === "archive");

      /* bucket principal: snapshots estándar, costo EBS:SnapshotUsage */
      {
        const { byInstance, unmapped: bucketUnmapped } = allocateBucket(
          dayTotals.primary,
          standard,
          date,
        );
        for (const [instanceKey, cost] of byInstance) {
          const row = upsertRow(instanceKey === "__null__" ? null : instanceKey, linkedAccount, region);
          row.byDay.set(date, (row.byDay.get(date) || 0) + cost);
        }
        if (bucketUnmapped >= 0) unmapped += bucketUnmapped;
        else credits += bucketUnmapped;
      }

      /* bucket archive: snapshots en tier archive */
      {
        const { byInstance, unmapped: bucketUnmapped } = allocateBucket(
          dayTotals.archive,
          archive,
          date,
        );
        for (const [instanceKey, cost] of byInstance) {
          const row = upsertRow(instanceKey === "__null__" ? null : instanceKey, linkedAccount, region);
          row.byDay.set(date, (row.byDay.get(date) || 0) + cost);
        }
        if (bucketUnmapped >= 0) unmapped += bucketUnmapped;
        else credits += bucketUnmapped;
      }
    }

    /* otros conceptos (copy / fast restore) por cuenta y día */
    for (const [key, amount] of otherByDay) {
      const [linkedAccount] = key.split("|");
      if (linkedFilter && !linkedFilter.has(linkedAccount)) continue;
      ceTotal += amount;
      otherConcepts += amount;
    }
  });

  /* contadores de snapshots actuales por instancia */
  for (const [linkedAccount, byRegion] of snapshotsByAccount) {
    if (linkedFilter && !linkedFilter.has(linkedAccount)) continue;
    for (const [region, regionSnapshots] of byRegion) {
      for (const s of regionSnapshots) {
        const row = upsertRow(s.instanceId, linkedAccount, region);
        row.snapshotCount++;
        row.gb += s.gb;
      }
    }
  }

  const dayCount = days.length || 1;
  const resultRows: Ec2BackupCostRow[] = [...rows.values()]
    .map((row) => {
      const cost = [...row.byDay.values()].reduce((a, b) => a + b, 0);
      let instanceName: string;
      if (row.instanceId === "sin-instancia") {
        instanceName = "Snapshots sin instancia (manuales)";
      } else if (row.instanceId === "sin-credenciales") {
        instanceName = "Cuenta sin credenciales en el inventario";
      } else {
        instanceName = instanceNames.get(row.instanceId) || row.instanceId;
      }
      return {
        instanceId: row.instanceId,
        instanceName,
        accountId: row.accountId,
        accountName: row.accountName,
        region: row.region,
        snapshotCount: row.snapshotCount,
        gb: row.gb,
        cost: Number(cost.toFixed(4)),
        avgPerDay: Number((cost / dayCount).toFixed(4)),
        byDate: aggregateByGranularity(
          [...row.byDay.entries()]
            .map(([date, cost2]) => ({ date, cost: cost2 }))
            .sort((a, b) => a.date.localeCompare(b.date)),
          params.granularity,
        ),
      };
    })
    .sort((a, b) => b.cost - a.cost);

  const computed = resultRows.reduce((acc, r) => acc + r.cost, 0);

  const result: Ec2BackupCostResult = {
    success: true,
    start: params.start,
    end: params.end,
    granularity: params.granularity,
    rows: resultRows,
    totals: {
      ce: Number(ceTotal.toFixed(4)),
      computed: Number(computed.toFixed(4)),
      otherConcepts: Number(otherConcepts.toFixed(4)),
      unmapped: Number(unmapped.toFixed(4)),
      credits: Number(credits.toFixed(4)),
      gb: resultRows.reduce((acc, r) => acc + r.gb, 0),
      snapshotCount: resultRows.reduce((acc, r) => acc + r.snapshotCount, 0),
    },
    accountsQueried: queryAccounts.length,
    accountsFailed: failed,
    warnings,
    cached: false,
    durationMs: Date.now() - started,
  };

  cache.set(cacheKey, { ts: Date.now(), value: result });
  return result;
}
