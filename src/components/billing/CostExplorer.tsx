"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  CalendarDays,
  Check,
  ChevronDown,
  Database,
  Download,
  HardDrive,
  Layers,
  Loader2,
  Package,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Tags,
  WalletCards,
  X,
} from "lucide-react";

import {
  Ec2BackupCostResult,
  ExplorerFacetsResult,
  ExplorerFacetValue,
  ExplorerGranularity,
  ExplorerGroupBy,
  ExplorerMetric,
  ExplorerResult,
} from "@/types/billing";

/* ──────────────────────────────
   Explorador de costos con paridad del AWS Cost Explorer:
   rango de fechas, granularidad, agrupar por dimensión o tag,
   filtros (servicio, tipo de uso, cuenta, región, instancia, tag)
   y vista dedicada de backups EC2 por instancia.
   ────────────────────────────── */

const GRADIENT = "linear-gradient(135deg, #561EEA, #E152AE)";

const GROUP_BY_OPTIONS: { value: ExplorerGroupBy; label: string }[] = [
  { value: "SERVICE", label: "Servicio" },
  { value: "USAGE_TYPE", label: "Tipo de uso" },
  { value: "REGION", label: "Región" },
  { value: "LINKED_ACCOUNT", label: "Cuenta vinculada" },
  { value: "INSTANCE_TYPE", label: "Tipo de instancia" },
  { value: "AZ", label: "Zona de disponibilidad" },
  { value: "OPERATION", label: "Operación" },
  { value: "PLATFORM", label: "Plataforma" },
  { value: "TENANCY", label: "Tenencia" },
  { value: "RECORD_TYPE", label: "Tipo de registro" },
  { value: "TAG", label: "Tag" },
];

const METRIC_OPTIONS: { value: ExplorerMetric; label: string }[] = [
  { value: "UnblendedCost", label: "Costos no mezclados" },
  { value: "AmortizedCost", label: "Costos amortizados" },
  { value: "BlendedCost", label: "Costos mezclados" },
  { value: "NetUnblendedCost", label: "No mezclados netos" },
  { value: "UsageQuantity", label: "Cantidad de uso" },
];

const TAG_KEYS = ["proyecto", "cliente", "aws:cloudformation:stack-name"];

const CHART_COLORS = [
  "#561EEA", "#E152AE", "#E9AF78", "#22d3ee", "#34d399",
  "#f9ab00", "#f472b6", "#a78bfa", "#fb7185", "#4ade80",
];

type Mode = "explorer" | "ec2Backups";

type FilterState = {
  services: string[];
  usageTypes: string[];
  regions: string[];
  accounts: string[];
  instanceTypes: string[];
  azs: string[];
  operations: string[];
  platforms: string[];
  tenancies: string[];
  recordTypes: string[];
  tagKey: string;
  tagValues: string[];
};

const EMPTY_FILTERS: FilterState = {
  services: [],
  usageTypes: [],
  regions: [],
  accounts: [],
  instanceTypes: [],
  azs: [],
  operations: [],
  platforms: [],
  tenancies: [],
  recordTypes: [],
  tagKey: "proyecto",
  tagValues: [],
};

function isoDate(d: Date) {
  return d.toISOString().split("T")[0];
}

function defaultStart() {
  return isoDate(new Date(Date.now() - 29 * 86400 * 1000));
}

function defaultEnd() {
  return isoDate(new Date());
}

function formatMoney(value: number, metric: ExplorerMetric = "UnblendedCost") {
  if (metric === "UsageQuantity") {
    return Number(value.toFixed(2)).toLocaleString("es-CO");
  }
  return value.toLocaleString("es-CO", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatDay(date: string, granularity: ExplorerGranularity) {
  if (granularity === "MONTHLY") return date;
  const [y, m, d] = date.split("-");
  return `${d}/${m}`;
}

function downloadCsv(filename: string, rows: (string | number)[][]) {
  const escape = (v: string | number) => {
    const s = String(v ?? "");
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = rows.map((r) => r.map(escape).join(";")).join("\n");
  const blob = new Blob([`\uFEFF${csv}`], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/* ── MultiSelect con búsqueda (opciones con costo) ── */

type MultiSelectProps = {
  label: string;
  options: ExplorerFacetValue[];
  selected: string[];
  onChange: (values: string[]) => void;
  onOpen?: () => void;
  loading?: boolean;
  placeholder?: string;
};

function MultiSelect({ label, options, selected, onChange, onOpen, loading, placeholder }: MultiSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q),
    );
  }, [options, query]);

  const toggle = (value: string) => {
    onChange(selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]);
  };

  return (
    <div ref={ref} className="relative min-w-0">
      <button
        type="button"
        onClick={() => {
          setOpen((c) => {
            const next = !c;
            if (next) onOpen?.();
            return next;
          });
        }}
        className={`flex w-full items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left text-xs transition ${
          selected.length > 0
            ? "border-[#561EEA]/60 bg-[#561EEA]/10 text-[var(--text-primary)]"
            : "border-[var(--border)] bg-[var(--bg-card)] text-[var(--text-secondary)] hover:border-[#561EEA]/40"
        }`}
      >
        <span className="min-w-0 truncate">
          <span className="font-medium">{label}</span>
          {selected.length > 0 && (
            <span className="ml-1.5 rounded-full bg-[#561EEA]/20 px-1.5 py-0.5 text-[10px] font-semibold text-[#c4b5fd]">
              {selected.length}
            </span>
          )}
        </span>
        {loading ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" /> : <ChevronDown className="h-3.5 w-3.5 shrink-0" />}
      </button>

      {open && (
        <div className="absolute z-30 mt-1 max-h-72 w-full min-w-[240px] overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--bg-card)] shadow-[0_18px_55px_rgba(0,0,0,0.35)]">
          <div className="border-b border-[var(--border)] p-2">
            <div className="flex items-center gap-2 rounded-md bg-[var(--bg-secondary,#1a1233)]/60 px-2">
              <Search className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={placeholder || "Buscar..."}
                className="w-full bg-transparent py-1.5 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)]"
              />
            </div>
          </div>
          <div className="max-h-56 overflow-y-auto">
            {filtered.length === 0 && (
              <p className="px-3 py-3 text-xs text-[var(--text-secondary)]">
                {loading ? "Cargando valores..." : "Sin valores"}
              </p>
            )}
            {filtered.slice(0, 300).map((option) => {
              const isSelected = selected.includes(option.value);
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => toggle(option.value)}
                  className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs transition hover:bg-[#561EEA]/10 ${
                    isSelected ? "bg-[#561EEA]/15 text-[var(--text-primary)]" : "text-[var(--text-secondary)]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border ${
                        isSelected ? "border-[#E152AE] bg-[#E152AE]" : "border-[var(--border)]"
                      }`}
                    >
                      {isSelected && <Check className="h-2.5 w-2.5 text-white" />}
                    </span>
                    <span className="truncate text-[var(--text-primary)]">{option.label}</span>
                  </span>
                  <span className="shrink-0 text-[10px] text-[var(--text-secondary)]">
                    ${option.cost.toFixed(0)}
                  </span>
                </button>
              );
            })}
            {filtered.length > 300 && (
              <p className="px-3 py-2 text-[10px] text-[var(--text-secondary)]">
                Mostrando 300 de {filtered.length} — usa el buscador
              </p>
            )}
          </div>
          {selected.length > 0 && (
            <button
              type="button"
              onClick={() => onChange([])}
              className="w-full border-t border-[var(--border)] px-3 py-2 text-left text-[11px] text-[var(--text-secondary)] hover:text-[#f970b8]"
            >
              Limpiar selección ({selected.length})
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/* ── Tooltip de gráficas ── */

function ChartTooltip({ active, payload, label, metric }: any) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-3 py-2 text-xs shadow-lg">
      <p className="mb-1 font-semibold text-[var(--text-primary)]">{label}</p>
      {payload.map((entry: any, i: number) => (
        <p key={i} className="text-[var(--text-secondary)]">
          <span className="text-[var(--text-primary)]">{entry.name}:</span>{" "}
          {formatMoney(Number(entry.value), metric)}
        </p>
      ))}
    </div>
  );
}

/* ── Componente principal ── */

export default function CostExplorer() {
  const [mode, setMode] = useState<Mode>("explorer");
  const [start, setStart] = useState(defaultStart());
  const [end, setEnd] = useState(defaultEnd());
  const [granularity, setGranularity] = useState<ExplorerGranularity>("DAILY");
  const [groupBy, setGroupBy] = useState<ExplorerGroupBy>("SERVICE");
  const [tagKey, setTagKey] = useState("proyecto");
  const [metric, setMetric] = useState<ExplorerMetric>("UnblendedCost");
  const [filters, setFilters] = useState<FilterState>(EMPTY_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);

  const [result, setResult] = useState<ExplorerResult | null>(null);
  const [backupResult, setBackupResult] = useState<Ec2BackupCostResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [facets, setFacets] = useState<Record<string, ExplorerFacetValue[]>>({});
  const [facetLoading, setFacetLoading] = useState<string | null>(null);

  const [groupSearch, setGroupSearch] = useState("");
  const [showAllGroups, setShowAllGroups] = useState(false);

  const isQuantity = metric === "UsageQuantity";

  /* ── Facets (cargados al abrir cada filtro) ── */

  const loadFacets = useCallback(
    async (dimension: ExplorerGroupBy, facetTagKey?: string, contextServices?: string[]) => {
      const key = `${dimension}|${facetTagKey || ""}`;
      if (facets[key] || facetLoading === key) return;
      setFacetLoading(key);
      try {
        const params = new URLSearchParams({
          dimension,
          start,
          end,
        });
        if (facetTagKey) params.set("tagKey", facetTagKey);
        const services = contextServices ?? filters.services;
        if (services.length > 0) params.set("services", services.join(","));
        const response = await fetch(`/api/billing/explorer/facets?${params.toString()}`);
        const json = (await response.json()) as ExplorerFacetsResult;
        if (json.success) {
          setFacets((current) => ({ ...current, [key]: json.values }));
        }
      } catch {
        /* silencioso: el dropdown queda vacío */
      } finally {
        setFacetLoading(null);
      }
    },
    [start, end, facets, facetLoading, filters.services],
  );

  /* ── Consulta principal ── */

  const runQuery = useCallback(
    async (options?: {
      refresh?: boolean;
      overrides?: Partial<FilterState>;
      overrideGroupBy?: ExplorerGroupBy;
      overrideTagKey?: string;
      overrideMode?: Mode;
    }) => {
      const activeFilters = { ...filters, ...(options?.overrides || {}) };
      const activeGroupBy = options?.overrideGroupBy || groupBy;
      const activeTagKey = options?.overrideTagKey || tagKey;
      const activeMode = options?.overrideMode || mode;

      setLoading(true);
      setError(null);

      try {
        if (activeMode === "ec2Backups") {
          const params = new URLSearchParams({ start, end, granularity });
          if (activeFilters.accounts.length > 0) params.set("accounts", activeFilters.accounts.join(","));
          if (options?.refresh) params.set("refresh", "1");
          const response = await fetch(`/api/billing/explorer/ec2-backups?${params.toString()}`);
          const json = (await response.json()) as Ec2BackupCostResult;
          if (!response.ok || !json.success) throw new Error("No se pudo consultar los backups EC2");
          setBackupResult(json);
        } else {
          const params = new URLSearchParams({
            start,
            end,
            granularity,
            groupBy: activeGroupBy,
            metric,
          });
          if (activeGroupBy === "TAG") params.set("tagKey", activeTagKey);
          const multi: [string, string[]][] = [
            ["services", activeFilters.services],
            ["usageTypes", activeFilters.usageTypes],
            ["regions", activeFilters.regions],
            ["accounts", activeFilters.accounts],
            ["instanceTypes", activeFilters.instanceTypes],
            ["azs", activeFilters.azs],
            ["operations", activeFilters.operations],
            ["platforms", activeFilters.platforms],
            ["tenancies", activeFilters.tenancies],
            ["recordTypes", activeFilters.recordTypes],
          ];
          for (const [name, values] of multi) {
            if (values.length > 0) params.set(name, values.join(","));
          }
          if (activeFilters.tagValues.length > 0) {
            params.set("tags", `${activeFilters.tagKey}:${activeFilters.tagValues.join(",")}`);
          }
          if (options?.refresh) params.set("refresh", "1");
          const response = await fetch(`/api/billing/explorer?${params.toString()}`);
          const json = (await response.json()) as ExplorerResult;
          if (!response.ok || !json.success) throw new Error("No se pudo consultar el explorador de costos");
          setResult(json);
        }
      } catch (queryError) {
        setError(queryError instanceof Error ? queryError.message : "Error desconocido");
      } finally {
        setLoading(false);
      }
    },
    [start, end, granularity, groupBy, tagKey, metric, filters, mode],
  );

  useEffect(() => {
    runQuery();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ── Presets ── */

  const applyPresetBackups = async () => {
    setMode("explorer");
    setFilters((current) => ({
      ...current,
      services: ["EC2 - Other"],
      usageTypes: [],
      tagKey: "proyecto",
      tagValues: [],
    }));
    setGroupBy("TAG");
    setTagKey("proyecto");

    /* tipos de uso de snapshot EBS (incluye prefijos de región) */
    const params = new URLSearchParams({
      dimension: "USAGE_TYPE",
      start,
      end,
      services: "EC2 - Other",
    });
    let usageTypes: string[] = [];
    try {
      const response = await fetch(`/api/billing/explorer/facets?${params.toString()}`);
      const json = (await response.json()) as ExplorerFacetsResult;
      if (json.success) {
        usageTypes = json.values
          .map((v) => v.value)
          .filter((v) => /EBS:Snapshot|EBS:FastSnapshotRestore/i.test(v));
        setFacets((current) => ({ ...current, "USAGE_TYPE|": json.values }));
      }
    } catch {
      /* sin facets: se consulta solo por servicio */
    }

    runQuery({
      overrideMode: "explorer",
      overrides: {
        ...filters,
        services: ["EC2 - Other"],
        usageTypes,
        tagKey: "proyecto",
        tagValues: [],
      },
      overrideGroupBy: "TAG",
      overrideTagKey: "proyecto",
    });
  };

  const applyPresetBackupsByInstance = () => {
    setMode("ec2Backups");
    setGroupBy("SERVICE");
    runQuery({ overrideMode: "ec2Backups" });
  };

  const applyPreset = (presetServices: string[], presetGroupBy: ExplorerGroupBy) => {
    setMode("explorer");
    setFilters({ ...EMPTY_FILTERS, services: presetServices });
    setGroupBy(presetGroupBy);
    runQuery({
      overrideMode: "explorer",
      overrides: { ...EMPTY_FILTERS, services: presetServices },
      overrideGroupBy: presetGroupBy,
    });
  };

  const clearAll = () => {
    setFilters(EMPTY_FILTERS);
    setGroupBy("SERVICE");
    setMode("explorer");
    runQuery({
      overrideMode: "explorer",
      overrides: EMPTY_FILTERS,
      overrideGroupBy: "SERVICE",
    });
  };

  /* ── Derivados ── */

  const activeFilterCount = useMemo(() => {
    const f = filters;
    return [
      f.services.length > 0,
      f.usageTypes.length > 0,
      f.regions.length > 0,
      f.accounts.length > 0,
      f.instanceTypes.length > 0,
      f.azs.length > 0,
      f.operations.length > 0,
      f.platforms.length > 0,
      f.tenancies.length > 0,
      f.recordTypes.length > 0,
      f.tagValues.length > 0,
    ].filter(Boolean).length;
  }, [filters]);

  const timeseries = useMemo(() => {
    if (mode !== "explorer" || !result) return [];
    return result.timeseries.map((p) => ({
      name: formatDay(p.date, result.granularity),
      value: p.cost,
    }));
  }, [mode, result]);

  const topGroups = useMemo(() => {
    if (mode !== "explorer" || !result) return [];
    return result.groups.slice(0, 10).map((g) => ({ name: g.label, value: g.cost }));
  }, [mode, result]);

  const visibleGroups = useMemo(() => {
    if (!result) return [];
    const q = groupSearch.trim().toLowerCase();
    const filtered = q
      ? result.groups.filter(
          (g) => g.label.toLowerCase().includes(q) || g.key.toLowerCase().includes(q),
        )
      : result.groups;
    return showAllGroups ? filtered : filtered.slice(0, 100);
  }, [result, groupSearch, showAllGroups]);

  const backupRows = useMemo(() => {
    if (mode !== "ec2Backups" || !backupResult) return [];
    const q = groupSearch.trim().toLowerCase();
    if (!q) return backupResult.rows;
    return backupResult.rows.filter(
      (r) =>
        r.instanceName.toLowerCase().includes(q) ||
        r.instanceId.toLowerCase().includes(q) ||
        r.accountName.toLowerCase().includes(q),
    );
  }, [mode, backupResult, groupSearch]);

  const avgPerPeriod = useMemo(() => {
    if (!result || result.timeseries.length === 0) return 0;
    return result.total / result.timeseries.length;
  }, [result]);

  /* ── Export CSV ── */

  const exportCsv = () => {
    if (mode === "ec2Backups" && backupResult) {
      const rows: (string | number)[][] = [
        ["Instancia", "Nombre", "Cuenta", "Región", "Snapshots", "GB", `Costo ${start} a ${end}`, "Promedio/día"],
        ...backupRows.map((r) => [
          r.instanceId,
          r.instanceName,
          r.accountName,
          r.region,
          r.snapshotCount,
          r.gb,
          r.cost.toFixed(2),
          r.avgPerDay.toFixed(2),
        ]),
      ];
      downloadCsv(`backups-ec2-${start}_${end}.csv`, rows);
      return;
    }
    if (!result) return;
    const rows: (string | number)[][] = [
      ["Grupo", "Costo", "Participación %", ...result.timeseries.map((p) => p.date)],
      ...result.groups.map((g) => [
        g.label,
        g.cost.toFixed(2),
        g.share,
        ...result.timeseries.map((p) => (g.byDate.find((d) => d.date === p.date)?.cost || 0).toFixed(2)),
      ]),
    ];
    downloadCsv(`explorador-${result.groupBy}-${start}_${end}.csv`, rows);
  };

  const groupByLabel =
    GROUP_BY_OPTIONS.find((o) => o.value === (groupBy === "TAG" ? "TAG" : groupBy))?.label || groupBy;

  /* ── Render ── */

  return (
    <div className="space-y-5">
      {/* Presets */}
      <section className="panel">
        <div className="flex flex-wrap items-center gap-2 px-5 py-4">
          <span className="mr-1 flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
            <SlidersHorizontal className="h-4 w-4 text-[#E152AE]" />
            Vistas rápidas
          </span>
          <button
            type="button"
            onClick={applyPresetBackups}
            className="rounded-lg border border-[#561EEA]/40 bg-[#561EEA]/15 px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[#561EEA]/70 hover:bg-[#561EEA]/25"
          >
            <HardDrive className="mr-1.5 inline h-3.5 w-3.5" />
            Backups EC2
          </button>
          <button
            type="button"
            onClick={applyPresetBackupsByInstance}
            className="rounded-lg border border-[#E152AE]/40 bg-[#E152AE]/15 px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:border-[#E152AE]/70 hover:bg-[#E152AE]/25"
          >
            <Server className="mr-1.5 inline h-3.5 w-3.5" />
            Backups EC2 por instancia
          </button>
          <button
            type="button"
            onClick={() =>
              applyPreset(
                ["EC2 - Other", "Amazon Elastic Compute Cloud - Compute"],
                "SERVICE",
              )
            }
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[#561EEA]/50 hover:text-[var(--text-primary)]"
          >
            EC2 completo
          </button>
          <button
            type="button"
            onClick={() =>
              applyPreset(
                ["Amazon Simple Storage Service"],
                "USAGE_TYPE",
              )
            }
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[#561EEA]/50 hover:text-[var(--text-primary)]"
          >
            S3
          </button>
          <button
            type="button"
            onClick={() =>
              applyPreset(
                [
                  "Amazon Relational Database Service",
                  "Amazon Aurora",
                  "Amazon ElastiCache",
                  "Amazon DocumentDB",
                ],
                "SERVICE",
              )
            }
            className="rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-[#561EEA]/50 hover:text-[var(--text-primary)]"
          >
            Bases de datos
          </button>
          <button
            type="button"
            onClick={clearAll}
            className="ml-auto rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:border-red-400/50 hover:text-red-200"
          >
            <X className="mr-1.5 inline h-3.5 w-3.5" />
            Limpiar
          </button>
        </div>
      </section>

      {/* Controles */}
      <section className="panel">
        <div className="flex flex-col gap-4 px-5 py-4">
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-xs text-[var(--text-secondary)]">
              Inicio
              <input
                type="date"
                value={start}
                max={end}
                onChange={(e) => setStart(e.target.value)}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[#561EEA]/60"
              />
            </label>
            <label className="flex flex-col gap-1 text-xs text-[var(--text-secondary)]">
              Fin
              <input
                type="date"
                value={end}
                min={start}
                onChange={(e) => setEnd(e.target.value)}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[#561EEA]/60"
              />
            </label>

            <div className="flex overflow-hidden rounded-lg border border-[var(--border)]">
              {(["DAILY", "MONTHLY"] as ExplorerGranularity[]).map((g) => (
                <button
                  key={g}
                  type="button"
                  onClick={() => setGranularity(g)}
                  className={`px-3 py-2 text-xs font-medium transition ${
                    granularity === g
                      ? "bg-[#561EEA] text-white"
                      : "bg-[var(--bg-card)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {g === "DAILY" ? "Diario" : "Mensual"}
                </button>
              ))}
            </div>

            <label className="flex flex-col gap-1 text-xs text-[var(--text-secondary)]">
              Agrupar por
              <select
                value={groupBy}
                onChange={(e) => setGroupBy(e.target.value as ExplorerGroupBy)}
                disabled={mode === "ec2Backups"}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[#561EEA]/60 disabled:opacity-50"
              >
                {GROUP_BY_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>

            {groupBy === "TAG" && mode === "explorer" && (
              <label className="flex flex-col gap-1 text-xs text-[var(--text-secondary)]">
                Tag
                <select
                  value={tagKey}
                  onChange={(e) => setTagKey(e.target.value)}
                  className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[#561EEA]/60"
                >
                  {TAG_KEYS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="flex flex-col gap-1 text-xs text-[var(--text-secondary)]">
              Métrica
              <select
                value={metric}
                onChange={(e) => setMetric(e.target.value as ExplorerMetric)}
                disabled={mode === "ec2Backups"}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[#561EEA]/60 disabled:opacity-50"
              >
                {METRIC_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              onClick={() => runQuery()}
              disabled={loading}
              className="flex items-center gap-2 rounded-lg px-4 py-2 text-xs font-semibold text-white shadow-lg transition hover:opacity-90 disabled:opacity-60"
              style={{ background: GRADIENT }}
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <WalletCards className="h-4 w-4" />}
              Consultar
            </button>
            <button
              type="button"
              onClick={() => runQuery({ refresh: true })}
              disabled={loading}
              title="Vuelve a consultar AWS (ignora caché de 10 min)"
              className="secondary-button flex items-center gap-2 text-xs"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Actualizar
            </button>
          </div>

          {/* Filtros */}
          <div className="flex flex-col gap-3 border-t border-[var(--border)] pt-3">
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => setFiltersOpen((c) => !c)}
                className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]"
              >
                <SlidersHorizontal className="h-3.5 w-3.5 text-[#561EEA]" />
                Filtros
                {activeFilterCount > 0 && (
                  <span className="rounded-full border border-[#561EEA]/40 bg-[#561EEA]/15 px-2 py-0.5 text-[10px] font-semibold text-[#c4b5fd]">
                    {activeFilterCount} activo{activeFilterCount === 1 ? "" : "s"}
                  </span>
                )}
                <ChevronDown className={`h-3.5 w-3.5 text-[var(--text-secondary)] transition-transform ${filtersOpen ? "rotate-180" : ""}`} />
              </button>
              <span className="text-[11px] text-[var(--text-secondary)]">
                {mode === "ec2Backups"
                  ? "Vista: costo de backups EC2 por instancia (snapshots EBS)"
                  : `Agrupado por ${groupByLabel}`}
              </span>
            </div>

            {filtersOpen && (
              <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5">
                <MultiSelect
                  label="Servicio"
                  options={facets["SERVICE|"] || []}
                  selected={filters.services}
                  loading={facetLoading === "SERVICE|"}
                  onChange={(v) => {
                    setFilters((c) => ({ ...c, services: v }));
                    setFacets((c) => ({ ...c, "USAGE_TYPE|": [] }));
                  }}
                  onOpen={() => loadFacets("SERVICE")}
                  placeholder="Buscar servicio..."
                />
                <MultiSelect
                  label="Tipo de uso"
                  options={facets["USAGE_TYPE|"] || []}
                  selected={filters.usageTypes}
                  loading={facetLoading === "USAGE_TYPE|"}
                  onChange={(v) => setFilters((c) => ({ ...c, usageTypes: v }))}
                  onOpen={() => loadFacets("USAGE_TYPE")}
                  placeholder="Ej: EBS:SnapshotUsage"
                />
                <MultiSelect
                  label="Cuenta"
                  options={facets["LINKED_ACCOUNT|"] || []}
                  selected={filters.accounts}
                  loading={facetLoading === "LINKED_ACCOUNT|"}
                  onChange={(v) => setFilters((c) => ({ ...c, accounts: v }))}
                  onOpen={() => loadFacets("LINKED_ACCOUNT")}
                />
                <MultiSelect
                  label="Región"
                  options={facets["REGION|"] || []}
                  selected={filters.regions}
                  loading={facetLoading === "REGION|"}
                  onChange={(v) => setFilters((c) => ({ ...c, regions: v }))}
                  onOpen={() => loadFacets("REGION")}
                />
                <MultiSelect
                  label="Tipo de instancia"
                  options={facets["INSTANCE_TYPE|"] || []}
                  selected={filters.instanceTypes}
                  loading={facetLoading === "INSTANCE_TYPE|"}
                  onChange={(v) => setFilters((c) => ({ ...c, instanceTypes: v }))}
                  onOpen={() => loadFacets("INSTANCE_TYPE")}
                />
                <MultiSelect
                  label="Zona (AZ)"
                  options={facets["AZ|"] || []}
                  selected={filters.azs}
                  loading={facetLoading === "AZ|"}
                  onChange={(v) => setFilters((c) => ({ ...c, azs: v }))}
                  onOpen={() => loadFacets("AZ")}
                />
                <MultiSelect
                  label="Operación"
                  options={facets["OPERATION|"] || []}
                  selected={filters.operations}
                  loading={facetLoading === "OPERATION|"}
                  onChange={(v) => setFilters((c) => ({ ...c, operations: v }))}
                  onOpen={() => loadFacets("OPERATION")}
                />
                <MultiSelect
                  label="Plataforma"
                  options={facets["PLATFORM|"] || []}
                  selected={filters.platforms}
                  loading={facetLoading === "PLATFORM|"}
                  onChange={(v) => setFilters((c) => ({ ...c, platforms: v }))}
                  onOpen={() => loadFacets("PLATFORM")}
                />
                <MultiSelect
                  label="Tenencia"
                  options={facets["TENANCY|"] || []}
                  selected={filters.tenancies}
                  loading={facetLoading === "TENANCY|"}
                  onChange={(v) => setFilters((c) => ({ ...c, tenancies: v }))}
                  onOpen={() => loadFacets("TENANCY")}
                />
                <MultiSelect
                  label="Tipo de registro"
                  options={facets["RECORD_TYPE|"] || []}
                  selected={filters.recordTypes}
                  loading={facetLoading === "RECORD_TYPE|"}
                  onChange={(v) => setFilters((c) => ({ ...c, recordTypes: v }))}
                  onOpen={() => loadFacets("RECORD_TYPE")}
                />
                <div className="col-span-2 flex items-end gap-2 md:col-span-3 xl:col-span-5">
                  <label className="flex w-40 flex-col gap-1 text-xs text-[var(--text-secondary)]">
                    Tag (clave)
                    <select
                      value={filters.tagKey}
                      onChange={(e) => {
                        setFilters((c) => ({ ...c, tagKey: e.target.value, tagValues: [] }));
                        setFacets((c) => ({ ...c, [`TAG|${e.target.value}`]: [] }));
                      }}
                      className="rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-2 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[#561EEA]/60"
                    >
                      {TAG_KEYS.map((k) => (
                        <option key={k} value={k}>
                          {k}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="min-w-[220px] flex-1">
                    <MultiSelect
                      label="Tag (valores)"
                      options={facets[`TAG|${filters.tagKey}`] || []}
                      selected={filters.tagValues}
                      loading={facetLoading === `TAG|${filters.tagKey}`}
                      onChange={(v) => setFilters((c) => ({ ...c, tagValues: v }))}
                      onOpen={() => loadFacets("TAG", filters.tagKey)}
                      placeholder="Ej: guardium"
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </section>

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {error}
        </div>
      )}

      {loading && !result && !backupResult ? (
        <div className="panel flex items-center justify-center gap-3 px-5 py-16 text-sm text-[var(--text-secondary)]">
          <Loader2 className="h-5 w-5 animate-spin text-[#E152AE]" />
          Consultando AWS Cost Explorer (36 cuentas)...
        </div>
      ) : (
        <>
          {/* KPIs */}
          {mode === "explorer" && result && (
            <section className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
              <div className="panel flex items-center gap-3 px-5 py-4">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#561EEA]/30 bg-[#561EEA]/10">
                  <WalletCards className="h-5 w-5 text-[#a78bfa]" />
                </span>
                <div className="min-w-0">
                  <p className="text-xs text-[var(--text-secondary)]">Total del período</p>
                  <p className="truncate text-lg font-semibold text-[var(--text-primary)]">
                    {formatMoney(result.total, metric)}
                  </p>
                </div>
              </div>
              <div className="panel flex items-center gap-3 px-5 py-4">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#E152AE]/30 bg-[#E152AE]/10">
                  <CalendarDays className="h-5 w-5 text-[#f970b8]" />
                </span>
                <div className="min-w-0">
                  <p className="text-xs text-[var(--text-secondary)]">
                    Promedio por {granularity === "DAILY" ? "día" : "mes"}
                  </p>
                  <p className="truncate text-lg font-semibold text-[var(--text-primary)]">
                    {formatMoney(avgPerPeriod, metric)}
                  </p>
                </div>
              </div>
              <div className="panel flex items-center gap-3 px-5 py-4">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#E9AF78]/30 bg-[#E9AF78]/10">
                  <Layers className="h-5 w-5 text-[#E9AF78]" />
                </span>
                <div className="min-w-0">
                  <p className="text-xs text-[var(--text-secondary)]">Grupos ({groupByLabel})</p>
                  <p className="truncate text-lg font-semibold text-[var(--text-primary)]">
                    {result.groups.length.toLocaleString("es-CO")}
                  </p>
                </div>
              </div>
              <div className="panel flex items-center gap-3 px-5 py-4">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-400/10">
                  <Database className="h-5 w-5 text-cyan-300" />
                </span>
                <div className="min-w-0">
                  <p className="text-xs text-[var(--text-secondary)]">Cuentas cubiertas</p>
                  <p className="truncate text-lg font-semibold text-[var(--text-primary)]">
                    {result.accountsCovered ?? result.accountsQueried}
                    <span className="ml-1 text-[10px] font-normal text-[var(--text-secondary)]">
                      {result.accountsQueried} consulta(s){result.cached ? " · caché" : ""}
                    </span>
                  </p>
                </div>
              </div>
            </section>
          )}

          {mode === "ec2Backups" && backupResult && (
            <section className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
              <div className="panel flex items-center gap-3 px-5 py-4">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#561EEA]/30 bg-[#561EEA]/10">
                  <WalletCards className="h-5 w-5 text-[#a78bfa]" />
                </span>
                <div className="min-w-0">
                  <p className="text-xs text-[var(--text-secondary)]">Total CE (snapshots EBS)</p>
                  <p className="truncate text-lg font-semibold text-[var(--text-primary)]">
                    {formatMoney(backupResult.totals.ce)}
                  </p>
                </div>
              </div>
              <div className="panel flex items-center gap-3 px-5 py-4">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#E152AE]/30 bg-[#E152AE]/10">
                  <Server className="h-5 w-5 text-[#f970b8]" />
                </span>
                <div className="min-w-0">
                  <p className="text-xs text-[var(--text-secondary)]">Instancias con backups</p>
                  <p className="truncate text-lg font-semibold text-[var(--text-primary)]">
                    {backupResult.rows.filter((r) => r.instanceId !== "sin-instancia").length}
                  </p>
                </div>
              </div>
              <div className="panel flex items-center gap-3 px-5 py-4">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#E9AF78]/30 bg-[#E9AF78]/10">
                  <HardDrive className="h-5 w-5 text-[#E9AF78]" />
                </span>
                <div className="min-w-0">
                  <p className="text-xs text-[var(--text-secondary)]">Snapshots / GB</p>
                  <p className="truncate text-lg font-semibold text-[var(--text-primary)]">
                    {backupResult.totals.snapshotCount} / {backupResult.totals.gb.toLocaleString("es-CO")} GB
                  </p>
                </div>
              </div>
              <div className="panel flex items-center gap-3 px-5 py-4">
                <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-cyan-400/30 bg-cyan-400/10">
                  <Package className="h-5 w-5 text-cyan-300" />
                </span>
                <div className="min-w-0">
                  <p className="text-xs text-[var(--text-secondary)]">Coherencia con CE</p>
                  <p className="truncate text-lg font-semibold text-[var(--text-primary)]">
                    {formatMoney(
                      backupResult.totals.computed +
                        backupResult.totals.otherConcepts +
                        backupResult.totals.unmapped +
                        backupResult.totals.credits,
                    )}
                    <span className="ml-1 text-[10px] text-[var(--text-secondary)]">= total CE</span>
                  </p>
                </div>
              </div>
            </section>
          )}

          {/* Avisos */}
          {mode === "explorer" && result && result.warnings.length > 0 && (
            <div className="flex items-start gap-2 rounded-xl border border-[#f9ab00]/30 bg-[#f9ab00]/10 px-4 py-3 text-xs text-[#f9ab00]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {result.accountsFailed} cuenta(s) no respondieron: {result.warnings.slice(0, 3).join("; ")}
                {result.warnings.length > 3 ? "..." : ""}
              </span>
            </div>
          )}
          {mode === "ec2Backups" && backupResult && backupResult.warnings.length > 0 && (
            <div className="flex items-start gap-2 rounded-xl border border-[#f9ab00]/30 bg-[#f9ab00]/10 px-4 py-3 text-xs text-[#f9ab00]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {backupResult.accountsFailed} cuenta(s) no respondieron: {backupResult.warnings.slice(0, 3).join("; ")}
              </span>
            </div>
          )}

          {/* Gráficas modo explorador */}
          {mode === "explorer" && result && result.timeseries.length > 0 && (
            <section className="grid grid-cols-1 gap-4 xl:grid-cols-[1.4fr_1fr]">
              <div className="panel p-5">
                <p className="mb-1 text-sm font-semibold text-[var(--text-primary)]">
                  Serie temporal ({granularity === "DAILY" ? "diaria" : "mensual"})
                </p>
                <p className="mb-4 text-xs text-[var(--text-secondary)]">
                  {METRIC_OPTIONS.find((m) => m.value === metric)?.label} · {start} → {end}
                </p>
                <ResponsiveContainer width="100%" height={300}>
                  <AreaChart data={timeseries}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.18)" />
                    <XAxis dataKey="name" stroke="rgb(148,163,184)" fontSize={11} />
                    <YAxis
                      stroke="rgb(148,163,184)"
                      fontSize={11}
                      tickFormatter={(v) => (isQuantity ? `${Number(v).toFixed(0)}` : `$${Number(v).toFixed(0)}`)}
                    />
                    <Tooltip content={<ChartTooltip metric={metric} />} />
                    <Area type="monotone" dataKey="value" name="Costo" stroke="#561EEA" fill="#561EEA" fillOpacity={0.2} strokeWidth={2} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>

              <div className="panel p-5">
                <p className="mb-1 text-sm font-semibold text-[var(--text-primary)]">Top {groupByLabel.toLowerCase()}s</p>
                <p className="mb-4 text-xs text-[var(--text-secondary)]">Los 10 con mayor costo del período</p>
                <ResponsiveContainer width="100%" height={300}>
                  <BarChart data={topGroups} layout="vertical" margin={{ left: 10, right: 20 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.18)" />
                    <XAxis
                      type="number"
                      stroke="rgb(148,163,184)"
                      fontSize={11}
                      tickFormatter={(v) => (isQuantity ? `${Number(v).toFixed(0)}` : `$${Number(v).toFixed(0)}`)}
                    />
                    <YAxis type="category" dataKey="name" width={150} stroke="rgb(148,163,184)" fontSize={10} />
                    <Tooltip content={<ChartTooltip metric={metric} />} />
                    <Bar dataKey="value" name="Costo" radius={[0, 6, 6, 0]}>
                      {topGroups.map((_, i) => (
                        <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]} />
                      ))}
                    </Bar>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </section>
          )}

          {/* Gráfica backups por instancia */}
          {mode === "ec2Backups" && backupResult && backupResult.rows.length > 0 && (
            <section className="panel p-5">
              <p className="mb-1 text-sm font-semibold text-[var(--text-primary)]">
                Top instancias por costo de backups
              </p>
              <p className="mb-4 text-xs text-[var(--text-secondary)]">
                Costo de snapshots EBS ({start} → {end}) atribuido por instancia
              </p>
              <ResponsiveContainer width="100%" height={320}>
                <BarChart
                  data={backupResult.rows
                    .filter((r) => r.instanceId !== "sin-instancia")
                    .slice(0, 12)
                    .map((r) => ({ name: r.instanceName, value: r.cost }))}
                  layout="vertical"
                  margin={{ left: 10, right: 20 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.18)" />
                  <XAxis type="number" stroke="rgb(148,163,184)" fontSize={11} tickFormatter={(v) => `$${Number(v).toFixed(0)}`} />
                  <YAxis type="category" dataKey="name" width={170} stroke="rgb(148,163,184)" fontSize={10} />
                  <Tooltip content={<ChartTooltip metric="UnblendedCost" />} />
                  <Bar dataKey="value" name="Costo" radius={[0, 6, 6, 0]}>
                    {backupResult.rows.slice(0, 12).map((_, i) => (
                      <Cell key={i} fill={CHART_COLORS[i % CHART_COLORS.length]} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </section>
          )}

          {/* Tabla */}
          {mode === "explorer" && result && (
            <section className="panel">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-4">
                <div>
                  <p className="text-sm font-semibold text-[var(--text-primary)]">
                    Desglose por {groupByLabel.toLowerCase()}
                  </p>
                  <p className="text-xs text-[var(--text-secondary)]">
                    {result.groups.length.toLocaleString("es-CO")} grupos · {formatMoney(result.total, metric)} en total
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <div className="flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-2">
                    <Search className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                    <input
                      value={groupSearch}
                      onChange={(e) => setGroupSearch(e.target.value)}
                      placeholder="Buscar grupo..."
                      className="w-44 bg-transparent py-1.5 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)]"
                    />
                  </div>
                  <button type="button" onClick={exportCsv} className="secondary-button flex items-center gap-2 text-xs">
                    <Download className="h-3.5 w-3.5" />
                    CSV
                  </button>
                </div>
              </div>
              <div className="max-h-[520px] overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-[var(--bg-card)] text-[var(--text-secondary)]">
                    <tr className="border-b border-[var(--border)]">
                      <th className="px-5 py-2.5 font-medium">{groupByLabel}</th>
                      <th className="px-3 py-2.5 text-right font-medium">Costo</th>
                      <th className="px-3 py-2.5 text-right font-medium">%</th>
                      <th className="px-5 py-2.5 font-medium">Participación</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleGroups.map((group) => (
                      <tr key={group.key} className="border-b border-[var(--border)]/50 hover:bg-[#561EEA]/5">
                        <td className="max-w-[420px] truncate px-5 py-2 text-[var(--text-primary)]" title={group.label}>
                          {group.label}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right font-semibold text-[var(--text-primary)]">
                          {formatMoney(group.cost, metric)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right text-[var(--text-secondary)]">
                          {group.share.toFixed(1)}%
                        </td>
                        <td className="px-5 py-2">
                          <div className="h-1.5 w-full max-w-[240px] overflow-hidden rounded-full bg-[var(--border)]">
                            <div
                              className="h-full rounded-full"
                              style={{
                                width: `${Math.min(100, group.share)}%`,
                                background: GRADIENT,
                              }}
                            />
                          </div>
                        </td>
                      </tr>
                    ))}
                    {visibleGroups.length === 0 && (
                      <tr>
                        <td colSpan={4} className="px-5 py-6 text-center text-[var(--text-secondary)]">
                          Sin resultados con los filtros actuales
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              {result.groups.length > 100 && (
                <button
                  type="button"
                  onClick={() => setShowAllGroups((c) => !c)}
                  className="w-full border-t border-[var(--border)] px-5 py-2.5 text-xs font-medium text-[var(--text-secondary)] transition hover:text-[#a78bfa]"
                >
                  {showAllGroups ? "Mostrar top 100" : `Ver todos (${result.groups.length})`}
                </button>
              )}
            </section>
          )}

          {/* Tabla backups por instancia */}
          {mode === "ec2Backups" && backupResult && (
            <section className="panel">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-4">
                <div>
                  <p className="text-sm font-semibold text-[var(--text-primary)]">
                    Costo de backups por instancia
                  </p>
                  <p className="text-xs text-[var(--text-secondary)]">
                    {backupResult.rows.length} filas · CE: {formatMoney(backupResult.totals.ce)} · por instancia:{" "}
                    {formatMoney(backupResult.totals.computed)} · otros conceptos:{" "}
                    {formatMoney(backupResult.totals.otherConcepts)} · sin mapear:{" "}
                    {formatMoney(backupResult.totals.unmapped)} · créditos:{" "}
                    {formatMoney(backupResult.totals.credits)}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <div className="flex items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--bg-card)] px-2">
                    <Search className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                    <input
                      value={groupSearch}
                      onChange={(e) => setGroupSearch(e.target.value)}
                      placeholder="Buscar instancia (nombre o i-xxx)..."
                      className="w-56 bg-transparent py-1.5 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-secondary)]"
                    />
                  </div>
                  <button type="button" onClick={exportCsv} className="secondary-button flex items-center gap-2 text-xs">
                    <Download className="h-3.5 w-3.5" />
                    CSV
                  </button>
                </div>
              </div>
              <div className="max-h-[560px] overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-[var(--bg-card)] text-[var(--text-secondary)]">
                    <tr className="border-b border-[var(--border)]">
                      <th className="px-5 py-2.5 font-medium">Instancia</th>
                      <th className="px-3 py-2.5 font-medium">Nombre</th>
                      <th className="px-3 py-2.5 font-medium">Cuenta</th>
                      <th className="px-3 py-2.5 font-medium">Región</th>
                      <th className="px-3 py-2.5 text-right font-medium">Snapshots</th>
                      <th className="px-3 py-2.5 text-right font-medium">GB</th>
                      <th className="px-3 py-2.5 text-right font-medium">Costo período</th>
                      <th className="px-5 py-2.5 text-right font-medium">Prom./día</th>
                    </tr>
                  </thead>
                  <tbody>
                    {backupRows.map((row) => (
                      <tr
                        key={`${row.instanceId}|${row.accountId}|${row.region}`}
                        className="border-b border-[var(--border)]/50 hover:bg-[#561EEA]/5"
                      >
                        <td className="px-5 py-2 font-mono text-[11px] text-[var(--text-secondary)]">
                          {row.instanceId}
                        </td>
                        <td className="max-w-[220px] truncate px-3 py-2 text-[var(--text-primary)]" title={row.instanceName}>
                          {row.instanceName}
                        </td>
                        <td className="px-3 py-2 text-[var(--text-secondary)]">{row.accountName}</td>
                        <td className="px-3 py-2 text-[var(--text-secondary)]">{row.region}</td>
                        <td className="px-3 py-2 text-right text-[var(--text-secondary)]">{row.snapshotCount}</td>
                        <td className="px-3 py-2 text-right text-[var(--text-secondary)]">{row.gb}</td>
                        <td className="whitespace-nowrap px-3 py-2 text-right font-semibold text-[var(--text-primary)]">
                          {formatMoney(row.cost)}
                        </td>
                        <td className="whitespace-nowrap px-5 py-2 text-right text-[var(--text-secondary)]">
                          {formatMoney(row.avgPerDay)}
                        </td>
                      </tr>
                    ))}
                    {backupRows.length === 0 && (
                      <tr>
                        <td colSpan={8} className="px-5 py-6 text-center text-[var(--text-secondary)]">
                          Sin snapshots de backup en el período
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <p className="border-t border-[var(--border)] px-5 py-2.5 text-[11px] text-[var(--text-secondary)]">
                El costo CE de snapshots EBS se atribuye por GB de cada instancia (precio uniforme por
                región). Por instancia + otros conceptos (copias entre regiones / fast restore) + sin
                mapear (snapshots eliminados) + créditos = total CE, siempre. Las cuentas de la
                organización sin credenciales en el inventario se reportan como fila propia.
              </p>
            </section>
          )}
        </>
      )}
    </div>
  );
}
