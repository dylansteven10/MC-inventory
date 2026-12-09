export type BillingTagMap = {
  Cliente?: string;
  Proyecto?: string;
  Environment?: string;
  Owner?: string;
  CostCenter?: string;
  Application?: string;
  [key: string]: string | undefined;
};

export type BillingItem = {
  provider: string;
  accountName: string;
  accountId: string;
  service: string;
  region?: string;
  resourceId?: string;
  resourceName?: string;
  usageType?: string;
  usageQuantity?: number;
  cost: number;
  currency: string;
  month: string;
  tags?: BillingTagMap;
};

export type BillingFilters = {
  start?: string;
  end?: string;
  provider?: string;
  service?: string;
  account?: string;
  tagKey?: string;
  tagValue?: string;
  groupBy?: "SERVICE" | "ACCOUNT" | "PROVIDER" | "TAG";
  providers?: string[];
  accounts?: string[];
  services?: string[];
  regions?: string[];
  tags?: Record<string, string[]>;
  startDate?: string;
  endDate?: string;
  minCost?: number;
  maxCost?: number;
};

export type BillingGroupedData = {
  name: string;
  value: number;
};

export type BillingTrendPoint = {
  date: string;
  cost: number;
};

export type BillingSummary = {
  totalCost: number;
  awsCost: number;
  huaweiCost: number;
  topService: string;
  topAccount: string;
  topProject: string;
};

/* ───────────────────────────────────────────────
   Explorador de costos (paridad AWS Cost Explorer)
   ─────────────────────────────────────────────── */

export type ExplorerGranularity = "DAILY" | "MONTHLY";

export type ExplorerGroupBy =
  | "SERVICE"
  | "USAGE_TYPE"
  | "REGION"
  | "LINKED_ACCOUNT"
  | "INSTANCE_TYPE"
  | "AZ"
  | "OPERATION"
  | "PLATFORM"
  | "TENANCY"
  | "RECORD_TYPE"
  | "TAG";

export type ExplorerMetric =
  | "UnblendedCost"
  | "AmortizedCost"
  | "BlendedCost"
  | "NetUnblendedCost"
  | "UsageQuantity";

export type ExplorerQuery = {
  start: string;
  end: string;
  granularity: ExplorerGranularity;
  groupBy: ExplorerGroupBy;
  tagKey?: string;
  metric: ExplorerMetric;
  services?: string[];
  usageTypes?: string[];
  regions?: string[];
  accounts?: string[];
  instanceTypes?: string[];
  azs?: string[];
  operations?: string[];
  platforms?: string[];
  tenancies?: string[];
  recordTypes?: string[];
  tags?: Record<string, string[]>;
};

export type ExplorerFacetQuery = {
  dimension: ExplorerGroupBy;
  tagKey?: string;
  start: string;
  end: string;
  services?: string[];
  usageTypes?: string[];
  regions?: string[];
};

export type ExplorerGroupPoint = {
  date: string;
  cost: number;
};

export type ExplorerGroup = {
  key: string;
  label: string;
  cost: number;
  share: number;
  byDate: ExplorerGroupPoint[];
};

export type ExplorerResult = {
  success: boolean;
  start: string;
  end: string;
  granularity: ExplorerGranularity;
  groupBy: ExplorerGroupBy;
  tagKey?: string;
  metric: ExplorerMetric;
  total: number;
  unit: string;
  groups: ExplorerGroup[];
  timeseries: ExplorerGroupPoint[];
  accountsQueried: number;
  accountsCovered?: number;
  accountsFailed: number;
  warnings: string[];
  accountNames: Record<string, string>;
  cached: boolean;
  durationMs: number;
};

export type ExplorerFacetValue = {
  value: string;
  label: string;
  cost: number;
};

export type ExplorerFacetsResult = {
  success: boolean;
  dimension: string;
  tagKey?: string;
  values: ExplorerFacetValue[];
  accountsQueried: number;
  accountsCovered?: number;
  accountsFailed: number;
  warnings: string[];
  cached: boolean;
};

export type Ec2BackupCostRow = {
  instanceId: string;
  instanceName: string;
  accountId: string;
  accountName: string;
  region: string;
  snapshotCount: number;
  gb: number;
  cost: number;
  avgPerDay: number;
  byDate: ExplorerGroupPoint[];
};

export type Ec2BackupCostResult = {
  success: boolean;
  start: string;
  end: string;
  granularity: ExplorerGranularity;
  rows: Ec2BackupCostRow[];
  totals: {
    ce: number;
    computed: number;
    otherConcepts: number;
    unmapped: number;
    credits: number;
    gb: number;
    snapshotCount: number;
  };
  accountsQueried: number;
  accountsFailed: number;
  warnings: string[];
  cached: boolean;
  durationMs: number;
};
