import {
  CostExplorerClient,
  GetCostAndUsageCommand,
} from "@aws-sdk/client-cost-explorer";

import {
  ExplorerFacetQuery,
  ExplorerFacetsResult,
  ExplorerFacetValue,
  ExplorerGranularity,
  ExplorerGroup,
  ExplorerGroupBy,
  ExplorerGroupPoint,
  ExplorerMetric,
  ExplorerQuery,
  ExplorerResult,
} from "@/types/billing";

import {
  getUniqueAWSAccounts,
} from "@/lib/aws/accounts";

/*
  Explorador de costos con paridad del AWS Cost Explorer.

  Se consulta GetCostAndUsage por cada cuenta (paralelo, allSettled) y se
  fusionan los grupos. GetDimensionValues/GetTags están denegados por IAM,
  así que los facets se construyen con consultas agrupadas.
*/

const CE_REGION = "us-east-1";
const RESULT_TTL = 10 * 60 * 1000;
const FACET_TTL = 10 * 60 * 1000;
const MAX_PAGES = 20;

export const EXPLORER_DIMENSIONS: ExplorerGroupBy[] = [
  "SERVICE",
  "USAGE_TYPE",
  "REGION",
  "LINKED_ACCOUNT",
  "INSTANCE_TYPE",
  "AZ",
  "OPERATION",
  "PLATFORM",
  "TENANCY",
  "RECORD_TYPE",
];

/*
  Tags activados como cost allocation tags en las cuentas AWS
  (verificado en las 36 cuentas: solo estos devuelven valores).
*/
export const EXPLORER_TAG_KEYS = [
  "proyecto",
  "cliente",
  "aws:cloudformation:stack-name",
];

export const EXPLORER_METRICS: ExplorerMetric[] = [
  "UnblendedCost",
  "AmortizedCost",
  "BlendedCost",
  "NetUnblendedCost",
  "UsageQuantity",
];

const resultCache = new Map<string, { ts: number; value: ExplorerResult }>();
const facetCache = new Map<string, { ts: number; value: ExplorerFacetsResult }>();

type AWSAccountLite = {
  name: string;
  id: string;
  accessKeyId: string;
  secretAccessKey: string;
  regions?: string[];
};

/*
  Clasificación de cuentas frente al consolidated billing:

  - payer: su Cost Explorer incluye los costos de TODAS las cuentas
    vinculadas de la organización (p. ej. mtxcore-master-aws ve 43 cuentas).
  - member: cuenta que pertenece a un payer — NO se consulta individualmente
    porque su costo ya viene en la vista del payer (evita doble conteo).
  - standalone: cuenta sin payer (se consulta individualmente).

  La detección agrupa por LINKED_ACCOUNT: un payer devuelve >1 cuenta.
*/
export type AccountClassification = {
  payers: AWSAccountLite[];
  standalone: AWSAccountLite[];
  members: AWSAccountLite[];
  /** linked account IDs visibles por payer (incluye no gestionadas) */
  linkedByPayer: Map<string, string[]>;
  accountNames: Record<string, string>;
  /** cuentas a consultar directamente: payers + standalone */
  queryAccounts: AWSAccountLite[];
  /** total de cuentas cubiertas por las consultas */
  accountsCovered: number;
};

let classificationCache: { ts: number; value: AccountClassification } | null = null;
const CLASSIFICATION_TTL = 6 * 60 * 60 * 1000;

async function detectLinkedAccounts(
  account: AWSAccountLite,
): Promise<string[]> {
  const client = ceClient(account);
  const end = new Date().toISOString().split("T")[0];
  const start = new Date(Date.now() - 30 * 86400 * 1000).toISOString().split("T")[0];

  try {
    const response = await client.send(new GetCostAndUsageCommand({
      TimePeriod: { Start: start, End: end },
      Granularity: "MONTHLY",
      Metrics: ["UnblendedCost"],
      GroupBy: [{ Type: "DIMENSION", Key: "LINKED_ACCOUNT" }],
    }));
    const ids = new Set<string>();
    for (const period of response.ResultsByTime || []) {
      for (const group of period.Groups || []) {
        if (group.Keys?.[0]) ids.add(group.Keys[0]);
      }
    }
    return [...ids];
  } catch {
    return [account.id];
  }
}

export async function classifyAWSAccounts(): Promise<AccountClassification> {
  if (classificationCache && Date.now() - classificationCache.ts < CLASSIFICATION_TTL) {
    return classificationCache.value;
  }

  const accounts = getUniqueAWSAccounts() as AWSAccountLite[];
  const accountNames: Record<string, string> = {};
  for (const a of accounts) accountNames[a.id] = a.name;

  const linkedList = await Promise.all(
    accounts.map((a) => detectLinkedAccounts(a)),
  );

  const payers: AWSAccountLite[] = [];
  const rest: AWSAccountLite[] = [];
  const linkedByPayer = new Map<string, string[]>();

  accounts.forEach((account, i) => {
    const linked = linkedList[i];
    if (linked.length > 1) {
      payers.push(account);
      linkedByPayer.set(account.id, linked);
      for (const id of linked) {
        if (!accountNames[id]) accountNames[id] = `Cuenta ${id} (sin gestionar)`;
      }
    } else {
      rest.push(account);
    }
  });

  /* las cuentas que aparecen como vinculadas de un payer son miembros */
  const payerLinked = new Set<string>();
  for (const ids of linkedByPayer.values()) {
    for (const id of ids) payerLinked.add(id);
  }
  const finalMembers: AWSAccountLite[] = [];
  const finalStandalone: AWSAccountLite[] = [];
  for (const account of rest) {
    if (payerLinked.has(account.id)) {
      finalMembers.push(account);
    } else {
      finalStandalone.push(account);
    }
  }

  const queryAccounts = [...payers, ...finalStandalone];
  const accountsCovered =
    [...linkedByPayer.values()].reduce((acc, ids) => acc + ids.length, 0) +
    finalStandalone.length;

  const value: AccountClassification = {
    payers,
    standalone: finalStandalone,
    members: finalMembers,
    linkedByPayer,
    accountNames,
    queryAccounts,
    accountsCovered,
  };

  classificationCache = { ts: Date.now(), value };
  return value;
}

function ceClient(account: AWSAccountLite) {
  return new CostExplorerClient({
    region: CE_REGION,
    credentials: {
      accessKeyId: account.accessKeyId,
      secretAccessKey: account.secretAccessKey,
    },
  });
}

/* ── Filtro → Expression de CE ── */

export function buildExplorerFilter(q: ExplorerQuery) {
  const and: Record<string, unknown>[] = [];

  const dim = (key: string, values?: string[]) => {
    if (values && values.length > 0) {
      and.push({ Dimensions: { Key: key, Values: values } });
    }
  };

  dim("SERVICE", q.services);
  dim("USAGE_TYPE", q.usageTypes);
  dim("REGION", q.regions);
  dim("LINKED_ACCOUNT", q.accounts);
  dim("INSTANCE_TYPE", q.instanceTypes);
  dim("AZ", q.azs);
  dim("OPERATION", q.operations);
  dim("PLATFORM", q.platforms);
  dim("TENANCY", q.tenancies);
  dim("RECORD_TYPE", q.recordTypes);

  for (const [key, values] of Object.entries(q.tags || {})) {
    if (values.length > 0) {
      and.push({ Tags: { Key: key, Values: values } });
    }
  }

  if (and.length === 0) return undefined;
  if (and.length === 1) return and[0];
  return { And: and };
}

/*
  Los grupos TAG vienen como "proyecto$valor" y "proyecto$" (sin tag).
*/
export function parseTagGroupKey(rawKey: string) {
  const idx = rawKey.indexOf("$");
  if (idx < 0) return rawKey;
  const value = rawKey.slice(idx + 1);
  return value === "" ? "Sin tag" : value;
}

function labelForGroupKey(
  groupBy: ExplorerGroupBy,
  rawKey: string,
  accountNames: Record<string, string>,
) {
  if (groupBy === "TAG") return parseTagGroupKey(rawKey);
  if (groupBy === "LINKED_ACCOUNT") return accountNames[rawKey] || rawKey;
  return rawKey;
}

/* ── Consulta por cuenta (con paginación NextPageToken) ── */

type AccountQueryOutcome = {
  groups: Map<string, Map<string, number>>;
  totals: Map<string, number>;
  unit: string;
  error?: string;
};

async function runAccountExplorerQuery(
  account: AWSAccountLite,
  q: ExplorerQuery,
): Promise<AccountQueryOutcome> {
  const client = ceClient(account);
  const filter = buildExplorerFilter(q);
  const groupBy: { Type: "DIMENSION" | "TAG"; Key: string }[] = [{
    Type: q.groupBy === "TAG" ? "TAG" : "DIMENSION",
    Key: q.groupBy === "TAG" ? (q.tagKey || "proyecto") : q.groupBy,
  }];

  const groups = new Map<string, Map<string, number>>();
  const totals = new Map<string, number>();
  let unit = "USD";
  let token: string | undefined;
  let pages = 0;

  do {
    const response = await client.send(new GetCostAndUsageCommand({
      TimePeriod: { Start: q.start, End: q.end },
      Granularity: q.granularity,
      Metrics: [q.metric],
      Filter: filter,
      GroupBy: groupBy,
      NextPageToken: token,
    }));

    token = response.NextPageToken;
    pages++;

    for (const period of response.ResultsByTime || []) {
      const date = period.TimePeriod?.Start || "";

      /*
        CE no devuelve Total cuando hay GroupBy: el total del día es la
        suma de los grupos (cada línea de costo pertenece a un grupo).
      */
      let dayTotal = Number(period.Total?.[q.metric]?.Amount || 0);
      if (dayTotal === 0) {
        dayTotal = (period.Groups || []).reduce(
          (acc, g) => acc + Number(g.Metrics?.[q.metric]?.Amount || 0),
          0,
        );
      }
      totals.set(date, (totals.get(date) || 0) + dayTotal);
      const unitRaw = period.Total?.[q.metric]?.Unit;
      if (unitRaw) unit = unitRaw;

      for (const group of period.Groups || []) {
        const rawKey = group.Keys?.[0] || "(sin valor)";
        const amount = Number(group.Metrics?.[q.metric]?.Amount || 0);
        if (!groups.has(rawKey)) groups.set(rawKey, new Map());
        const byDate = groups.get(rawKey)!;
        byDate.set(date, (byDate.get(date) || 0) + amount);
      }
    }
  } while (token && pages < MAX_PAGES);

  return { groups, totals, unit };
}

function canonicalQueryKey(q: ExplorerQuery) {
  const sorted = <T,>(v?: T[]) => (v && v.length > 0 ? [...v].sort() : undefined);
  return JSON.stringify({
    start: q.start,
    end: q.end,
    granularity: q.granularity,
    groupBy: q.groupBy,
    tagKey: q.tagKey,
    metric: q.metric,
    services: sorted(q.services),
    usageTypes: sorted(q.usageTypes),
    regions: sorted(q.regions),
    accounts: sorted(q.accounts),
    instanceTypes: sorted(q.instanceTypes),
    azs: sorted(q.azs),
    operations: sorted(q.operations),
    platforms: sorted(q.platforms),
    tenancies: sorted(q.tenancies),
    recordTypes: sorted(q.recordTypes),
    tags: q.tags
      ? Object.fromEntries(Object.entries(q.tags).map(([k, v]) => [k, [...v].sort()]))
      : undefined,
  });
}

export async function runExplorerQuery(
  q: ExplorerQuery,
  options?: { refresh?: boolean },
): Promise<ExplorerResult> {
  const cacheKey = canonicalQueryKey(q);
  if (!options?.refresh) {
    const hit = resultCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < RESULT_TTL) {
      return { ...hit.value, cached: true };
    }
  }

  const started = Date.now();
  const classification = await classifyAWSAccounts();
  const accounts = classification.queryAccounts;
  const accountNames = classification.accountNames;

  const outcomes = await Promise.allSettled(
    accounts.map((a) => runAccountExplorerQuery(a, q)),
  );

  const merged = new Map<string, Map<string, number>>();
  const timeseries = new Map<string, number>();
  const warnings: string[] = [];
  let unit = "USD";
  let failed = 0;

  outcomes.forEach((outcome, i) => {
    const account = accounts[i];
    if (outcome.status !== "fulfilled" || outcome.value.error) {
      failed++;
      const reason =
        outcome.status === "rejected"
          ? String((outcome.reason as Error)?.name || outcome.reason)
          : outcome.value.error;
      warnings.push(`${account.name}: ${reason}`);
      return;
    }
    const { groups, totals, unit: accountUnit } = outcome.value;
    if (accountUnit) unit = accountUnit;

    for (const [date, amount] of totals) {
      timeseries.set(date, (timeseries.get(date) || 0) + amount);
    }
    for (const [rawKey, byDate] of groups) {
      if (!merged.has(rawKey)) merged.set(rawKey, new Map());
      const target = merged.get(rawKey)!;
      for (const [date, amount] of byDate) {
        target.set(date, (target.get(date) || 0) + amount);
      }
    }
  });

  const total = [...timeseries.values()].reduce((a, b) => a + b, 0);

  const groups: ExplorerGroup[] = [...merged.entries()]
    .map(([rawKey, byDate]) => {
      const cost = [...byDate.values()].reduce((a, b) => a + b, 0);
      return {
        key: rawKey,
        label: labelForGroupKey(q.groupBy, rawKey, accountNames),
        cost: Number(cost.toFixed(4)),
        share: total > 0 ? Number(((cost / total) * 100).toFixed(2)) : 0,
        byDate: [...byDate.entries()]
          .map(([date, cost2]) => ({ date, cost: Number(cost2.toFixed(4)) }))
          .sort((a, b) => a.date.localeCompare(b.date)),
      };
    })
    .sort((a, b) => b.cost - a.cost);

  const result: ExplorerResult = {
    success: true,
    start: q.start,
    end: q.end,
    granularity: q.granularity,
    groupBy: q.groupBy,
    tagKey: q.tagKey,
    metric: q.metric,
    total: Number(total.toFixed(4)),
    unit,
    groups,
    timeseries: [...timeseries.entries()]
      .map(([date, cost]) => ({ date, cost: Number(cost.toFixed(4)) }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    accountsQueried: accounts.length,
    accountsCovered: classification.accountsCovered,
    accountsFailed: failed,
    warnings,
    accountNames,
    cached: false,
    durationMs: Date.now() - started,
  };

  resultCache.set(cacheKey, { ts: Date.now(), value: result });
  return result;
}

/* ── Facets (valores disponibles de una dimensión) ── */

async function runAccountFacetQuery(
  account: AWSAccountLite,
  f: ExplorerFacetQuery,
) {
  const client = ceClient(account);
  const and: Record<string, unknown>[] = [];
  if (f.services?.length) and.push({ Dimensions: { Key: "SERVICE", Values: f.services } });
  if (f.usageTypes?.length) and.push({ Dimensions: { Key: "USAGE_TYPE", Values: f.usageTypes } });
  if (f.regions?.length) and.push({ Dimensions: { Key: "REGION", Values: f.regions } });

  const groupBy: { Type: "DIMENSION" | "TAG"; Key: string }[] = [{
    Type: f.dimension === "TAG" ? "TAG" : "DIMENSION",
    Key: f.dimension === "TAG" ? (f.tagKey || "proyecto") : f.dimension,
  }];

  const values = new Map<string, number>();
  let token: string | undefined;
  let pages = 0;

  do {
    const response = await client.send(new GetCostAndUsageCommand({
      TimePeriod: { Start: f.start, End: f.end },
      Granularity: "MONTHLY",
      Metrics: ["UnblendedCost"],
      Filter: and.length ? (and.length === 1 ? and[0] : { And: and }) : undefined,
      GroupBy: groupBy,
      NextPageToken: token,
    }));
    token = response.NextPageToken;
    pages++;

    for (const period of response.ResultsByTime || []) {
      for (const group of period.Groups || []) {
        const rawKey = group.Keys?.[0] || "(sin valor)";
        const amount = Number(group.Metrics?.UnblendedCost?.Amount || 0);
        values.set(rawKey, (values.get(rawKey) || 0) + amount);
      }
    }
  } while (token && pages < MAX_PAGES);

  return values;
}

export async function getExplorerFacets(
  f: ExplorerFacetQuery,
): Promise<ExplorerFacetsResult> {
  const cacheKey = JSON.stringify({
    dimension: f.dimension,
    tagKey: f.tagKey,
    start: f.start,
    end: f.end,
    services: f.services?.slice().sort(),
    usageTypes: f.usageTypes?.slice().sort(),
    regions: f.regions?.slice().sort(),
  });
  const hit = facetCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < FACET_TTL) {
    return { ...hit.value, cached: true };
  }

  const classification = await classifyAWSAccounts();
  const accounts = classification.queryAccounts;
  const accountNames = classification.accountNames;

  const outcomes = await Promise.allSettled(
    accounts.map((a) => runAccountFacetQuery(a, f)),
  );

  const merged = new Map<string, number>();
  const warnings: string[] = [];
  let failed = 0;

  outcomes.forEach((outcome, i) => {
    if (outcome.status !== "fulfilled") {
      failed++;
      warnings.push(`${accounts[i].name}: ${String((outcome.reason as Error)?.name || outcome.reason)}`);
      return;
    }
    for (const [rawKey, cost] of outcome.value) {
      merged.set(rawKey, (merged.get(rawKey) || 0) + cost);
    }
  });

  const values: ExplorerFacetValue[] = [...merged.entries()]
    .map(([rawKey, cost]) => ({
      value: rawKey,
      label: labelForGroupKey(f.dimension, rawKey, accountNames),
      cost: Number(cost.toFixed(2)),
    }))
    .sort((a, b) => b.cost - a.cost);

  const result: ExplorerFacetsResult = {
    success: true,
    dimension: f.dimension,
    tagKey: f.tagKey,
    values,
    accountsQueried: accounts.length,
    accountsCovered: classification.accountsCovered,
    accountsFailed: failed,
    warnings,
    cached: false,
  };

  facetCache.set(cacheKey, { ts: Date.now(), value: result });
  return result;
}

/*
  Utilidad para presets: dado un listado de usage types, devuelve los que
  corresponden a snapshots EBS (incluye variantes con prefijo de región,
  p. ej. USW2-EBS:SnapshotUsage).
*/
export function filterSnapshotUsageTypes(usageTypes: string[]) {
  return usageTypes.filter((u) => /EBS:Snapshot|EBS:FastSnapshotRestore/i.test(u));
}
