/**
 * Prueba del informe de RDS para FIN DE SEMANA (ventana fija: domingo
 * 2026-11-29, America/Bogota) + sanity check de día laborable (viernes
 * 2026-11-27).
 *
 * Bug reportado (30 nov 2026): el informe del domingo 29 mostraba la cuenta
 * invictus-qa con "invictus-db" SIN BACKUP (fallido) y la omitía de la lista
 * de excepciones, aunque en Configuración estaba la excepción de fin de
 * semana (invictus-qa / invictus-db / "Apagada los fines de semana").
 *
 * Causas raíz:
 * 1) El matching de excepciones solo comparaba el nombre de INSTANCIA
 *    (invictus-instance-db); el usuario configura el nombre que muestra el
 *    informe, que para clusters Aurora es el del CLUSTER (invictus-db).
 * 2) El alcance por cuenta nunca aplicaba: la UI guarda account_name pero el
 *    matcher solo revisaba account_id (siempre NULL). Sin alcance, el patrón
 *    "invictus-db" también excluía por substring accidental a
 *    "invictus-db-west" (invictus-cap-antioquia), una BD productiva CON
 *    backup que dejaba de monitorearse.
 *
 * La corrección (src/lib/email/db-exceptions.ts):
 * - Los patrones matchean primero el nombre de instancia y luego el del
 *   cluster (el nombre que se muestra en el informe).
 * - El alcance por cuenta aplica por account_id o por account_name.
 * - El tracking de weekend-exempt respeta el mismo alcance por cuenta.
 *
 * Verifica:
 * 1) Domingo: Total 100 / Excepciones 30 (24 fin de semana + 6 permanentes)
 *    / En plan 70 / Exitosos 70 / 0 fallidos
 * 2) invictus-qa | invictus-db aparece en las excepciones de fin de semana
 * 3) La cuenta invictus-qa no aparece en el informe (sus 2 BDs excluidas)
 * 4) invictus-db-west (cap-antioquia) sigue monitoreada y OK (no excluida)
 * 5) Los readers quedan excluidos en las 10 cuentas (patrón global)
 * 6) Los writers de producción siguen en el plan con su backup
 * 7) Viernes laborable: las excepciones de fin de semana NO excluyen
 *    (excepciones 6, en plan 94) e invictus-qa vuelve al plan con backup
 */
import "dotenv/config";

async function main() {
  process.env.DATABASE_URL =
    process.env.DATABASE_URL_OVERRIDE ||
    "postgresql://mc_inventory:" + (process.env.POSTGRES_PASSWORD || "") + "@172.17.0.2:5432/mc_inventory";
  process.env.DATABASE_SSL = "disable";

  const { generateRdsInformeData, generateRdsEmailHtml, generateRdsEmailText } = await import("@/lib/email/informe-rds");

  // Ventana fija: domingo 29 de noviembre de 2026 (America/Bogota, UTC-5)
  const sunday = {
    ymd: "20261129",
    startISO: "2026-11-29T05:00:00.000Z",
    endISO: "2026-11-30T05:00:00.000Z",
    label: "29 de noviembre de 2026",
  };

  const data = await generateRdsInformeData(sunday);
  const gs = data.globalSummary;

  console.log("=== Informe RDS domingo 2026-11-29 (fin de semana) ===\n");
  console.log("RESUMEN GLOBAL:");
  console.log(`  Total bases de datos : ${gs.totalAllDatabases}`);
  console.log(`  Excepciones          : ${gs.excludedDatabases} (${gs.excludedWeekend.length} fin de semana + ${gs.excludedPermanent.length} permanentes)`);
  console.log(`  En plan de backup    : ${gs.expectedDatabases}`);
  console.log(`  Con backup (exitosos): ${gs.coveredDatabases}`);
  console.log(`  Sin backup (fallidos): ${gs.missingDatabases}`);
  console.log(`  Exitosos/En plan     : ${gs.coveredDatabases}/${gs.expectedDatabases} (${gs.coveragePct}%)\n`);

  const accounts = data.aws.accounts.concat(data.huawei.accounts);

  const checks: Array<[string, boolean]> = [
    ["Total = 100 (mismo conteo que el módulo Bases de Datos)", gs.totalAllDatabases === 100],
    ["Excepciones = 30 (24 fin de semana + 6 permanentes)", gs.excludedDatabases === 30 && gs.excludedWeekend.length === 24 && gs.excludedPermanent.length === 6],
    ["En plan = Total - Excepciones (70)", gs.expectedDatabases === gs.totalAllDatabases - gs.excludedDatabases && gs.expectedDatabases === 70],
    ["Exitosos + Fallidos = En plan", gs.coveredDatabases + gs.missingDatabases === gs.expectedDatabases],
    ["0 fallidos y 100% del plan", gs.missingDatabases === 0 && gs.coveragePct === 100],
    ["invictus-qa | invictus-db en excepciones de fin de semana (match por nombre de cluster)", gs.excludedWeekend.some((e) => e.account === "invictus-qa" && e.name === "invictus-db")],
    ["invictus-qa | invictus-instance-db-reader excluida (patrón global de readers)", gs.excludedWeekend.some((e) => e.account === "invictus-qa" && e.name === "invictus-instance-db-reader")],
    ["La cuenta invictus-qa no aparece en el informe (sus 2 BDs excluidas)", !accounts.some((a) => a.accountName === "invictus-qa")],
    ["invictus-db-west YA NO se excluye por substring accidental (alcance por cuenta)", !gs.excludedWeekend.some((e) => e.name === "invictus-db-west")],
    ["invictus-db-cluster-west (cap-antioquia) monitoreada y OK", accounts.flatMap((a) => a.instances).some((i) => i.dbInstanceName === "invictus-db-cluster-west" && i.coverage === "OK")],
    ["Readers excluidos en las 10 cuentas", gs.excludedWeekend.filter((e) => e.name === "invictus-instance-db-reader").length === 10],
    ["rds-raspaqa excluida en acc_ux (alcance por nombre de cuenta)", gs.excludedWeekend.some((e) => e.name === "rds-raspaqa" && e.account === "acc_ux")],
    ["Writers de producción siguen en el plan (cluster invictus-dev)", accounts.some((a) => a.accountName === "invictus-dev" && a.instances.some((i) => i.dbInstanceName === "invictus-db"))],
  ];

  // Invariante de display: las filas representan TODAS las BDs del plan
  const expectedRows = accounts.flatMap((a) => a.instances).filter((i) => i.isExpected !== false);
  const represented = expectedRows.reduce((acc, i) => acc + (i.clusterMembers || 1), 0);
  checks.push([`Display representa las ${gs.expectedDatabases} BDs del plan`, represented === gs.expectedDatabases]);

  // HTML y texto
  const html = generateRdsEmailHtml(data);
  const text = generateRdsEmailText(data);
  checks.push(["HTML: excepción 'Cuenta: invictus-qa | Base de datos: invictus-db'", html.includes("Cuenta: <strong>invictus-qa</strong> | Base de datos: <strong>invictus-db</strong>")]);
  checks.push(["HTML: ratio 'Exitosos / En plan' 70 / 70", html.includes("70 / 70")]);
  checks.push(["HTML sin sección de la cuenta invictus-qa (0 BDs en plan)", !html.includes("557701608708")]);
  checks.push(["Texto: 'Exitosos / En plan: 70/70 (100%)'", text.includes("Exitosos / En plan: 70/70 (100%)")]);
  checks.push(["Texto sin sección de la cuenta invictus-qa", !text.includes("557701608708")]);

  console.log(`\nExcepciones de fin de semana (${gs.excludedWeekend.length}):`);
  for (const e of gs.excludedWeekend) console.log(`  ${e.account} | ${e.name}`);
  console.log(`\nExcepciones permanentes (${gs.excludedPermanent.length}):`);
  for (const e of gs.excludedPermanent) console.log(`  ${e.account} | ${e.name} (${e.reason})`);

  // --- Sanity check de día laborable (viernes 2026-11-27) ---
  // Las excepciones de fin de semana NO excluyen en días laborables:
  // invictus-qa vuelve al plan y debe tener backup (la BD está encendida).
  const friday = {
    ymd: "20261127",
    startISO: "2026-11-27T05:00:00.000Z",
    endISO: "2026-11-28T05:00:00.000Z",
    label: "27 de noviembre de 2026",
  };
  const wd = await generateRdsInformeData(friday);
  const wgs = wd.globalSummary;
  const wdAccounts = wd.aws.accounts.concat(wd.huawei.accounts);
  console.log(`\n=== Informe RDS viernes 2026-11-27 (día laborable) ===`);
  console.log(`Total: ${wgs.totalAllDatabases} | Excepciones: ${wgs.excludedDatabases} | En plan: ${wgs.expectedDatabases} | Exitosos: ${wgs.coveredDatabases} | Fallidos: ${wgs.missingDatabases}\n`);
  checks.push(["[Laborable] Excepciones = 6 (solo permanentes)", wgs.excludedDatabases === 6 && wgs.excludedWeekend.length === 0]);
  checks.push(["[Laborable] En plan 94 / Exitosos 94 / 0 fallidos", wgs.expectedDatabases === 94 && wgs.coveredDatabases === 94 && wgs.missingDatabases === 0]);
  checks.push(["[Laborable] invictus-qa en el plan con backup (cluster OK)", wdAccounts.filter((a) => a.accountName === "invictus-qa").some((a) => a.instances.some((i) => i.dbInstanceName === "invictus-db" && i.coverage === "OK"))]);

  let pass = 0;
  let fail = 0;
  console.log("=== CHECKS ===");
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
