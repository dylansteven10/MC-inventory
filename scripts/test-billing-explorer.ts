/**
 * Suite del explorador de costos (billing) — 3 dic 2026.
 *
 * Unitarias (siempre): parseo de tags de CE, construcción de filtros,
 * presets de usage types, extracción instancia desde snapshot, parseo de
 * parámetros, matemática de asignación por GB y agregación mensual.
 *
 * Live (LIVE=1): login con LOCAL_ADMIN y verificación de los 3 endpoints
 * contra la app desplegada, incluida la coherencia
 * Σ(instancias) + otros + sin mapear = total CE.
 *
 * Uso:  npx tsx scripts/test-billing-explorer.ts
 *       LIVE=1 npx tsx scripts/test-billing-explorer.ts
 */
import "dotenv/config";
import fs from "fs";

import {
  buildExplorerFilter,
  filterSnapshotUsageTypes,
  parseTagGroupKey,
} from "@/lib/billing/explorer";
import {
  allocateBucket,
  aggregateByGranularity,
  extractInstanceIdFromSnapshot,
  type SnapshotInfo,
} from "@/lib/billing/ec2-backup-costs";
import { parseExplorerQuery, parseFacetQuery } from "@/lib/billing/explorer-params";
import type { ExplorerQuery } from "@/types/billing";

let pass = 0;
let fail = 0;

function check(name: string, condition: boolean, detail?: string) {
  if (condition) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

/* ── Unitarias ── */

function unitTests() {
  console.log("\n[1] parseTagGroupKey (valores TAG de CE vienen como key$value)");
  check("proyecto$psl → psl", parseTagGroupKey("proyecto$psl") === "psl");
  check("proyecto$ → Sin tag", parseTagGroupKey("proyecto$") === "Sin tag");
  check("sin $ → tal cual", parseTagGroupKey("psl") === "psl");

  console.log("\n[2] buildExplorerFilter");
  const q1: ExplorerQuery = {
    start: "2026-10-01", end: "2026-12-03", granularity: "DAILY",
    groupBy: "SERVICE", metric: "UnblendedCost",
    services: ["EC2 - Other"],
  };
  const f1 = buildExplorerFilter(q1) as any;
  check("un filtro → Dimensions directo", f1?.Dimensions?.Key === "SERVICE" && f1?.Dimensions?.Values?.[0] === "EC2 - Other");

  const q2: ExplorerQuery = {
    ...q1,
    usageTypes: ["EBS:SnapshotUsage", "USW2-EBS:SnapshotUsage"],
    tags: { proyecto: ["guardium"] },
  };
  const f2 = buildExplorerFilter(q2) as any;
  check("múltiples → And[3]", Array.isArray(f2?.And) && f2.And.length === 3);
  check("tags → Tags expression", f2.And.some((x: any) => x.Tags?.Key === "proyecto" && x.Tags.Values[0] === "guardium"));
  check("sin filtros → undefined", buildExplorerFilter(q1) === undefined || buildExplorerFilter({ ...q1, services: undefined }) === undefined);

  console.log("\n[3] filterSnapshotUsageTypes (presets backups)");
  const usageTypes = [
    "EBS:SnapshotUsage", "USW2-EBS:SnapshotUsage", "EBS:SnapshotCopyUsage",
    "EBS:FastSnapshotRestore", "RDS:SnapshotUsage", "BoxUsage:t3.medium",
    "APSE2-EBS:SnapshotUsage",
  ];
  const filtered = filterSnapshotUsageTypes(usageTypes);
  check("incluye variantes de región", filtered.includes("EBS:SnapshotUsage") && filtered.includes("USW2-EBS:SnapshotUsage") && filtered.includes("APSE2-EBS:SnapshotUsage"));
  check("incluye copy y fast restore", filtered.includes("EBS:SnapshotCopyUsage") && filtered.includes("EBS:FastSnapshotRestore"));
  check("excluye RDS y compute", !filtered.includes("RDS:SnapshotUsage") && !filtered.includes("BoxUsage:t3.medium"));

  console.log("\n[4] extractInstanceIdFromSnapshot");
  check("tag aws:backup:source-resource", extractInstanceIdFromSnapshot(
    [{ Key: "aws:backup:source-resource", Value: "i-0a99919e53c838890:89C50AE3-6F06-BF15-8872-7EBA13A6C1E1" }],
    "",
  ) === "i-0a99919e53c838890");
  check("descripción CreateImage", extractInstanceIdFromSnapshot(
    [],
    "Created by CreateImage(i-008187667c435a287) for ami-0900eac5d8dda4ddb",
  ) === "i-008187667c435a287");
  check("sin mapeo → null", extractInstanceIdFromSnapshot([{ Key: "Name", Value: "BACKUP" }], "Manual snapshot") === null);

  console.log("\n[5] parseExplorerQuery");
  const sp = new URLSearchParams(
    "start=2026-10-01&end=2026-12-03&granularity=MONTHLY&groupBy=TAG&tagKey=proyecto" +
    "&services=EC2%20-%20Other&usageTypes=EBS:SnapshotUsage,USW2-EBS:SnapshotUsage" +
    "&tags=proyecto:guardium&metric=AmortizedCost",
  );
  const parsed = parseExplorerQuery(sp)!;
  check("rango", parsed.start === "2026-10-01" && parsed.end === "2026-12-03");
  check("granularidad MONTHLY", parsed.granularity === "MONTHLY");
  check("groupBy TAG + tagKey", parsed.groupBy === "TAG" && parsed.tagKey === "proyecto");
  check("lista por coma", parsed.usageTypes?.length === 2);
  check("tags key:values", parsed.tags?.proyecto?.[0] === "guardium");
  check("métrica", parsed.metric === "AmortizedCost");

  check("fechas inválidas → null", parseExplorerQuery(new URLSearchParams("start=2026-13-01&end=2026-12-03")) === null);
  check("start > end → null", parseExplorerQuery(new URLSearchParams("start=2026-12-03&end=2026-10-01")) === null);
  const defaults = parseExplorerQuery(new URLSearchParams(""))!;
  check("defaults: DAILY + SERVICE + UnblendedCost", defaults.granularity === "DAILY" && defaults.groupBy === "SERVICE" && defaults.metric === "UnblendedCost");
  check("groupBy inválido → SERVICE", parseExplorerQuery(new URLSearchParams("groupBy=RESOURCE_ID"))!.groupBy === "SERVICE");

  const facetParsed = parseFacetQuery(new URLSearchParams("dimension=TAG&tagKey=cliente"))!;
  check("parseFacetQuery TAG", facetParsed.dimension === "TAG" && facetParsed.tagKey === "cliente");

  console.log("\n[6] allocateBucket (asignación exacta por GB)");
  const day = "2026-12-01";
  const snaps: SnapshotInfo[] = [
    { snapshotId: "snap-1", instanceId: "i-a", gb: 100, startTime: new Date("2026-11-01"), tier: "standard" },
    { snapshotId: "snap-2", instanceId: "i-b", gb: 300, startTime: new Date("2026-11-15"), tier: "standard" },
    { snapshotId: "snap-3", instanceId: null, gb: 100, startTime: new Date("2026-11-20"), tier: "standard" },
  ];
  const alloc = allocateBucket(10, snaps, day);
  const sum = [...alloc.byInstance.values()].reduce((a, b) => a + b, 0);
  check("proporcional 100:300:100 de $10", Math.abs((alloc.byInstance.get("i-a") || 0) - 2) < 1e-9 && Math.abs((alloc.byInstance.get("i-b") || 0) - 6) < 1e-9);
  check("sin instancia → bucket __null__", Math.abs((alloc.byInstance.get("__null__") || 0) - 2) < 1e-9);
  check("Σ asignado = total (exacto)", Math.abs(sum - 10) < 1e-9 && alloc.unmapped === 0);

  const futureSnaps: SnapshotInfo[] = [
    { snapshotId: "snap-9", instanceId: "i-z", gb: 50, startTime: new Date("2026-12-20"), tier: "standard" },
  ];
  const allocFuture = allocateBucket(5, futureSnaps, day);
  check("snapshot futuro no cuenta → unmapped", allocFuture.byInstance.size === 0 && allocFuture.unmapped === 5);

  const empty = allocateBucket(7, [], day);
  check("sin snapshots → todo unmapped", empty.byInstance.size === 0 && empty.unmapped === 7);
  check("monto 0 → sin unmapped", allocateBucket(0, snaps, day).unmapped === 0);

  const negative = allocateBucket(-5, snaps, day);
  check("monto negativo (créditos) → unmapped negativo", negative.byInstance.size === 0 && negative.unmapped === -5);

  const partial: SnapshotInfo[] = [
    { snapshotId: "snap-4", instanceId: "i-a", gb: 100, startTime: new Date("2026-11-01"), tier: "standard" },
    { snapshotId: "snap-5", instanceId: "i-a", gb: 100, startTime: new Date("2026-12-15"), tier: "standard" },
  ];
  const allocPartial = allocateBucket(6, partial, day);
  check("GB del día solo con snapshots existentes (no diluye)", Math.abs((allocPartial.byInstance.get("i-a") || 0) - 6) < 1e-9 && allocPartial.unmapped === 0);

  console.log("\n[7] aggregateByGranularity");
  const points = [
    { date: "2026-11-01", cost: 1 }, { date: "2026-11-02", cost: 2 },
    { date: "2026-12-01", cost: 3 },
  ];
  const monthly = aggregateByGranularity(points, "MONTHLY");
  check("agrupa por mes", monthly.length === 2 && monthly[0].date === "2026-11" && Math.abs(monthly[0].cost - 3) < 1e-9);
  check("DAILY → tal cual", aggregateByGranularity(points, "DAILY").length === 3);
}

/* ── Live ── */

async function liveTests() {
  console.log("\n[8] LIVE: endpoints del explorador");

  const base = process.env.TEST_BASE_URL || "http://localhost:3000";
  const user = process.env.LOCAL_ADMIN_USER;
  const password = process.env.LOCAL_ADMIN_PASSWORD;
  if (!user || !password) {
    console.log("  ✗ LIVE requiere LOCAL_ADMIN_USER/LOCAL_ADMIN_PASSWORD");
    fail++;
    return;
  }

  const jar: string[] = [];
  const cookieHeader = () => jar.join("; ");

  const csrfResponse = await fetch(`${base}/api/auth/csrf`);
  const setCookies = csrfResponse.headers.getSetCookie?.() || [];
  for (const c of setCookies) jar.push(c.split(";")[0]);
  const { csrfToken } = await csrfResponse.json();

  const loginResponse = await fetch(`${base}/api/auth/callback/credentials`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieHeader() },
    body: new URLSearchParams({ csrfToken, username: user, password: password, json: "true" }),
  });
  for (const c of loginResponse.headers.getSetCookie?.() || []) jar.push(c.split(";")[0]);
  check("login", loginResponse.ok, `status ${loginResponse.status}`);

  const get = async (path: string) => {
    const r = await fetch(`${base}${path}`, { headers: { Cookie: cookieHeader() } });
    return { ok: r.ok, json: await r.json() };
  };

  /* explorador: SERVICE mensual (vista consolidada del payer) */
  const explorer = await get("/api/billing/explorer?granularity=MONTHLY&groupBy=SERVICE");
  check("explorador SERVICE responde", explorer.ok && explorer.json.success);
  check(
    "explorador: consulta consolidada cubre ≥36 cuentas",
    explorer.json.accountsQueried >= 1 && (explorer.json.accountsCovered ?? 0) >= 36,
    `queried=${explorer.json.accountsQueried} covered=${explorer.json.accountsCovered}`,
  );
  check("explorador: grupos > 0", explorer.json.groups?.length > 0);
  check("explorador: total > 0", explorer.json.total > 0, `total=${explorer.json.total}`);
  check("explorador: timeseries mensual", explorer.json.timeseries?.length >= 1);

  /* explorador: backups EC2 por tag proyecto (escenario del usuario) */
  const backups = await get(
    "/api/billing/explorer?granularity=DAILY&groupBy=TAG&tagKey=proyecto" +
    "&services=EC2%20-%20Other&usageTypes=EBS:SnapshotUsage",
  );
  check("backups por tag proyecto responde", backups.ok && backups.json.success);
  check("backups: labels sin prefijo key$", (backups.json.groups || []).every((g: any) => !g.label.includes("$") || g.label === "proyecto$"));
  check("backups: total > 0", backups.json.total > 0, `total=${backups.json.total}`);

  /* facets */
  const facets = await get("/api/billing/explorer/facets?dimension=USAGE_TYPE&services=EC2%20-%20Other");
  check("facets USAGE_TYPE responde", facets.ok && facets.json.success);
  check("facets incluye EBS:SnapshotUsage", (facets.json.values || []).some((v: any) => v.value === "EBS:SnapshotUsage"));

  const tagFacets = await get("/api/billing/explorer/facets?dimension=TAG&tagKey=proyecto");
  check("facets TAG proyecto responde", tagFacets.ok && tagFacets.json.success);
  check("facets TAG: valores sin $", (tagFacets.json.values || []).every((v: any) => !v.label.includes("$") || v.label === "proyecto$"));

  /* backups por instancia: coherencia */
  const start = new Date(Date.now() - 29 * 86400 * 1000).toISOString().split("T")[0];
  const end = new Date().toISOString().split("T")[0];
  const byInstance = await get(`/api/billing/explorer/ec2-backups?start=${start}&end=${end}`);
  check("backups por instancia responde", byInstance.ok && byInstance.json.success);
  const t = byInstance.json.totals || {};
  check("backups por instancia: filas > 0", (byInstance.json.rows || []).length > 0);
  check(
    "coherencia: por instancia + otros + sin mapear + créditos = CE",
    Math.abs(t.computed + t.otherConcepts + t.unmapped + (t.credits || 0) - t.ce) < 0.05,
    `computed=${t.computed} otros=${t.otherConcepts} sinMapear=${t.unmapped} creditos=${t.credits} ce=${t.ce}`,
  );
  const named = (byInstance.json.rows || []).find((r: any) => r.instanceId === "i-07aac437cc1ea90ac");
  check(
    "instancia conocida con nombre de inventario",
    Boolean(named && named.instanceName === "ec2-ux-ftg-qa" && named.cost > 0),
    named ? `name=${named.instanceName} cost=${named.cost}` : "no encontrada",
  );
  check("cada fila tiene byDate", (byInstance.json.rows || []).every((r: any) => Array.isArray(r.byDate) && r.byDate.length > 0));
  const noCred = (byInstance.json.rows || []).filter((r: any) => r.instanceId === "sin-credenciales");
  check(
    "cuentas vinculadas sin credenciales reportadas como fila (coherencia)",
    noCred.length === 0 ||
      noCred.every(
        (r: any) =>
          r.instanceName === "Cuenta sin credenciales en el inventario" && Boolean(r.accountId),
      ),
    `${noCred.length} fila(s) sin credenciales`,
  );

  /* caché */
  const cached = await get("/api/billing/explorer?granularity=MONTHLY&groupBy=SERVICE");
  check("segunda consulta sirve caché", cached.json.cached === true);
}

async function main() {
  console.log("═══ Suite explorador de costos (billing) ═══");
  unitTests();
  if (process.env.LIVE === "1") {
    await liveTests();
  } else {
    console.log("\n(live omitido — LIVE=1 para ejecutarlo)");
  }
  console.log(`\n═══ Resultado: ${pass} ✓ / ${fail} ✗ ═══`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
