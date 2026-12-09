/**
 * Prueba de los conteos del informe de bases de datos (RDS):
 *
 * El usuario reportó: Total 101 (el módulo de Bases de Datos registra 100),
 * Excepciones 6, En plan 81 (incoherente), Cobertura 100%.
 *
 * Causas raíz:
 * 1) El total sumaba una BD manual de OBS (Femfuturo) que no está en el
 *    inventario → ahora el total es el del módulo (100) y Femfuturo se
 *    reporta en una sección aparte "BD con backup en OBS".
 * 2) La deduplicación de clusters Aurora/DocumentDB saltaba los miembros
 *    adicionales sin contarlos en ok/failed/missing (100 - 6 = 94 en plan,
 *    pero mostraba 80 tras deduplicar 14 miembros).
 *
 * Esta prueba verifica que:
 * 1) Total = 100 (mismo conteo que el módulo Bases de Datos)
 * 2) En plan de backup = Total - Excepciones (94)
 * 3) Exitosos = En plan cuando todo tiene backup (94)
 * 4) Los miembros de cluster cuentan individualmente en las métricas
 * 5) Femfuturo (OBS) está en sección aparte, fuera de los conteos
 * 6) La etiqueta "Exitosos / En plan" reemplaza a "Cobertura"
 */
import "dotenv/config";

async function main() {
  process.env.DATABASE_URL =
    process.env.DATABASE_URL_OVERRIDE ||
    "postgresql://mc_inventory:" + (process.env.POSTGRES_PASSWORD || "") + "@172.17.0.2:5432/mc_inventory";
  process.env.DATABASE_SSL = "disable";

  const { generateRdsInformeData, generateRdsEmailHtml, generateRdsEmailText } = await import("@/lib/email/informe-rds");

  // Día anterior (ayer) — ventana real con datos del collector
  const { getPreviousDayBogota } = await import("@/lib/email/compliance");
  const day = getPreviousDayBogota();
  console.log(`=== Informe RDS para ${day.ymd} (${day.label}) ===\n`);

  // Este test verifica los conteos de un día LABORABLE (excepciones 6, en
  // plan 94, filas de cluster multi-instancia). Si el día anterior es fin de
  // semana, los conteos correspondientes (excepciones 30, en plan 70,
  // readers excluidos, sin filas multi-instancia) se verifican en
  // scripts/test-rds-weekend.ts con una ventana fija.
  const { isWeekend } = await import("@/lib/backups/date-utils");
  if (isWeekend(day.ymd)) {
    console.log(`El día anterior (${day.label}) es fin de semana: los conteos de fin de semana se verifican con scripts/test-rds-weekend.ts.`);
    process.exit(0);
  }

  const data = await generateRdsInformeData(day);
  const gs = data.globalSummary;

  console.log("RESUMEN GLOBAL:");
  console.log(`  Total bases de datos : ${gs.totalAllDatabases}`);
  console.log(`  Excepciones          : ${gs.excludedDatabases}`);
  console.log(`  En plan de backup    : ${gs.expectedDatabases}`);
  console.log(`  Con backup (exitosos): ${gs.coveredDatabases}`);
  console.log(`  Sin backup (fallidos): ${gs.missingDatabases}`);
  console.log(`  Exitosos/En plan     : ${gs.coveredDatabases}/${gs.expectedDatabases} (${gs.coveragePct}%)`);
  console.log(`  Volumen total        : ${(gs.totalBytes / 1024 ** 3).toFixed(2)} GB\n`);

  // Conteo de miembros de cluster esperados (del inventario)
  const { getExpectedDatabases } = await import("@/lib/email/compliance");
  const { filterExcludedDatabases } = await import("@/lib/email/db-exceptions");
  const expectedAll = await getExpectedDatabases();
  const targetIsWeekend = isWeekend(day.ymd);
  const { included } = await filterExcludedDatabases(
    expectedAll,
    (e) => e.resourceName,
    targetIsWeekend,
    (e) => e.accountName,
    (e) => e.accountId,
    (e) => e.clusterId || "",
  );
  const clusterMembers = included.filter((e) => e.clusterId).length;
  const clusters = new Set(
    included
      .filter((e) => e.clusterId)
      .map((e) => e.provider + "|" + e.accountId + "|" + e.region + "|" + e.clusterId!.toLowerCase()),
  );
  console.log(`Miembros de cluster en el plan: ${clusterMembers} en ${clusters.size} clusters (dedup display: ${clusterMembers - clusters.size} filas menos)\n`);

  const checks: Array<[string, boolean]> = [
    ["En plan = Total - Excepciones", gs.expectedDatabases === gs.totalAllDatabases - gs.excludedDatabases],
    ["Total = 100 (mismo conteo que el módulo Bases de Datos)", gs.totalAllDatabases === 100],
    ["En plan = 94 (100 - 6)", gs.expectedDatabases === 94],
    ["Exitosos + Sin backup = En plan", gs.coveredDatabases + gs.missingDatabases === gs.expectedDatabases],
    ["Exitosos = En plan (todo con backup)", gs.coveredDatabases === gs.expectedDatabases],
    ["Cobertura = 100%", gs.coveragePct === 100],
    ["Exitosos cuenta miembros de cluster (94, no 80)", gs.coveredDatabases === 94],
    ["Femfuturo (OBS) fuera de los conteos del inventario", !data.aws.accounts.concat(data.huawei.accounts).some((a) => a.accountName === "OBS")],
    ["Sección OBS con 1 BD (Femfuturo)", data.obsDatabases.length === 1 && data.obsDatabases[0].name === "Femfuturo"],
    ["Femfuturo OK con backup del día anterior", data.obsDatabases[0].coverage === "OK" && !!data.obsDatabases[0].snapshotId],
  ];

  // Per-account: contadores = suma de instancias esperadas por cuenta
  for (const rep of [data.aws, data.huawei]) {
    for (const acc of rep.accounts) {
      if (acc.successfulSnapshots + acc.missingInstances !== acc.instanceCount) {
        checks.push([`Cuenta ${acc.accountName}: exitosos+fallidos = total`, false]);
      }
    }
  }

  // Display: una fila por cluster, con clusterMembers > 1 en el badge
  const clusterRows = data.aws.accounts
    .concat(data.huawei.accounts)
    .flatMap((a) => a.instances.map((i) => ({ acc: a.accountName, i })))
    .filter((r) => r.i.matchedViaCluster);
  const multiMemberRows = clusterRows.filter((r) => (r.i.clusterMembers || 1) > 1);
  console.log(`Filas de cluster en display: ${clusterRows.length} (de las cuales ${multiMemberRows.length} son multi-instancia)`);
  for (const r of multiMemberRows.slice(0, 5)) {
    console.log(`  ${r.acc}: ${r.i.dbInstanceName} · ${r.i.clusterMembers} inst. · ${r.i.coverage}`);
  }
  checks.push(["Filas de cluster multi-instancia existen (14 miembros deduplicados)", multiMemberRows.length > 0]);

  // Invariante: las filas de display (instancias esperadas) representan TODAS las DBs del plan
  const expectedRows = data.aws.accounts
    .concat(data.huawei.accounts)
    .flatMap((a) => a.instances)
    .filter((i) => i.isExpected !== false);
  const represented = expectedRows.reduce((a, i) => a + (i.clusterMembers || 1), 0);
  console.log(`Filas esperadas en display: ${expectedRows.length} que representan ${represented} DBs del plan`);
  checks.push([`Display representa las ${gs.expectedDatabases} DBs del plan`, represented === gs.expectedDatabases]);

  // HTML: etiqueta "Exitosos / En plan" presente y "Cobertura" ausente en el resumen
  const html = generateRdsEmailHtml(data);
  checks.push(["HTML contiene 'Exitosos / En plan'", html.includes("Exitosos / En plan")]);
  checks.push(["HTML muestra ratio 94 / 94", html.includes("94 / 94")]);
  checks.push(["HTML sin tarjeta 'Cobertura' del resumen RDS", !/>Cobertura</.test(html)]);
  checks.push(["HTML contiene sección 'Bases de datos con backup en OBS'", html.includes("Bases de datos con backup en OBS")]);
  checks.push(["HTML sección OBS muestra Femfuturo", html.includes("Femfuturo")]);

  // Texto: línea con ratio
  const text = generateRdsEmailText(data);
  checks.push(["Texto contiene 'Exitosos / En plan: 94/94 (100%)'", text.includes("Exitosos / En plan: 94/94 (100%)")]);
  checks.push(["Texto contiene sección OBS con Femfuturo", text.includes("BASES DE DATOS CON BACKUP EN OBS") && text.includes("Femfuturo")]);

  // Excepciones listadas
  console.log(`\nExcepciones (${gs.excludedDatabases}): ${gs.excludedNames.join(", ")}`);
  checks.push(["Excepciones = 6", gs.excludedDatabases === 6]);

  let pass = 0;
  let fail = 0;
  console.log("\n=== CHECKS ===");
  for (const [label, ok] of checks) {
    if (ok) {
      pass++;
      console.log(`  ✓ ${label}`);
    } else {
      fail++;
      console.log(`  ✗ ${label}`);
    }
  }
  console.log(`\n${pass}/${pass + fail} checks pasan`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
