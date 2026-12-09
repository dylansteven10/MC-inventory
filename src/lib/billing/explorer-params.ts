import {
  ExplorerFacetQuery,
  ExplorerGranularity,
  ExplorerGroupBy,
  ExplorerMetric,
  ExplorerQuery,
} from "@/types/billing";

import {
  EXPLORER_DIMENSIONS,
  EXPLORER_METRICS,
  EXPLORER_TAG_KEYS,
} from "@/lib/billing/explorer";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isoDate(d: Date) {
  return d.toISOString().split("T")[0];
}

export function defaultRange() {
  const end = new Date();
  const start = new Date(end.getTime() - 29 * 86400 * 1000);
  return { start: isoDate(start), end: isoDate(end) };
}

/*
  Acepta parámetros repetidos (?x=a&x=b) y separados por comas (?x=a,b).
*/
function readList(searchParams: URLSearchParams, name: string): string[] {
  const values: string[] = [];
  for (const raw of searchParams.getAll(name)) {
    for (const part of raw.split(",")) {
      const value = part.trim();
      if (value) values.push(value);
    }
  }
  return values;
}

/*
  tags=proyecto:guardium&tags=cliente:reditos (varios valores por coma)
*/
function readTags(searchParams: URLSearchParams): Record<string, string[]> {
  const tags: Record<string, string[]> = {};
  for (const raw of searchParams.getAll("tags")) {
    const idx = raw.indexOf(":");
    if (idx <= 0) continue;
    const key = raw.slice(0, idx).trim();
    const values = raw
      .slice(idx + 1)
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    if (key && values.length > 0) {
      tags[key] = [...(tags[key] || []), ...values];
    }
  }
  return tags;
}

function readRange(searchParams: URLSearchParams) {
  const fallback = defaultRange();
  const start = searchParams.get("start") || fallback.start;
  const end = searchParams.get("end") || fallback.end;
  if (!DATE_RE.test(start) || !DATE_RE.test(end) || start > end) {
    return null;
  }
  return { start, end };
}

export function parseExplorerQuery(searchParams: URLSearchParams): ExplorerQuery | null {
  const range = readRange(searchParams);
  if (!range) return null;

  const granularity: ExplorerGranularity =
    searchParams.get("granularity") === "MONTHLY" ? "MONTHLY" : "DAILY";

  const groupByRaw = (searchParams.get("groupBy") || "SERVICE") as ExplorerGroupBy;
  const groupBy = EXPLORER_DIMENSIONS.includes(groupByRaw) || groupByRaw === "TAG"
    ? groupByRaw
    : "SERVICE";

  const tagKeyRaw = searchParams.get("tagKey") || "proyecto";
  const tagKey = EXPLORER_TAG_KEYS.includes(tagKeyRaw) ? tagKeyRaw : "proyecto";

  const metricRaw = (searchParams.get("metric") || "UnblendedCost") as ExplorerMetric;
  const metric = EXPLORER_METRICS.includes(metricRaw) ? metricRaw : "UnblendedCost";

  const tags = readTags(searchParams);
  const tagKeyFilter = searchParams.get("tagKeyFilter");
  if (tagKeyFilter && !tags[tagKeyFilter]) {
    const values = readList(searchParams, "tagValues");
    if (values.length > 0) tags[tagKeyFilter] = values;
  }

  return {
    start: range.start,
    end: range.end,
    granularity,
    groupBy,
    tagKey: groupBy === "TAG" ? tagKey : undefined,
    metric,
    services: readList(searchParams, "services"),
    usageTypes: readList(searchParams, "usageTypes"),
    regions: readList(searchParams, "regions"),
    accounts: readList(searchParams, "accounts"),
    instanceTypes: readList(searchParams, "instanceTypes"),
    azs: readList(searchParams, "azs"),
    operations: readList(searchParams, "operations"),
    platforms: readList(searchParams, "platforms"),
    tenancies: readList(searchParams, "tenancies"),
    recordTypes: readList(searchParams, "recordTypes"),
    tags: Object.keys(tags).length > 0 ? tags : undefined,
  };
}

export function parseFacetQuery(searchParams: URLSearchParams): ExplorerFacetQuery | null {
  const range = readRange(searchParams);
  if (!range) return null;

  const dimensionRaw = (searchParams.get("dimension") || "SERVICE") as ExplorerGroupBy;
  const dimension = EXPLORER_DIMENSIONS.includes(dimensionRaw) || dimensionRaw === "TAG"
    ? dimensionRaw
    : "SERVICE";

  const tagKeyRaw = searchParams.get("tagKey") || "proyecto";
  const tagKey = EXPLORER_TAG_KEYS.includes(tagKeyRaw) ? tagKeyRaw : "proyecto";

  return {
    dimension,
    tagKey: dimension === "TAG" ? tagKey : undefined,
    start: range.start,
    end: range.end,
    services: readList(searchParams, "services"),
    usageTypes: readList(searchParams, "usageTypes"),
    regions: readList(searchParams, "regions"),
  };
}
