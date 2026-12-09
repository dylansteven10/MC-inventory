/**
 * Prueba del overhaul de la Bitácora de Backups (30 nov 2026).
 *
 * Bugs reportados con filtro 01/11/2026 → 30/11/2026 (pestaña Servidores):
 * 1) Efectividad 100.0% pese a 382 fallidos de 7700 registros (fórmula
 *    capped a 100 y por instancias, no por días).
 * 2) "Con backup" = 263 > 241 servidores totales (contaba instancias
 *    muertas: nodos CCE, servidores eliminados — 265 vs 241 del plan).
 * 3) Etiqueta FALLIDOS redundante (fallido = sin backup, dijo el usuario).
 * 4) El total esperado debe ser servidores × días = 241 × 30 = 7230;
 *    cualquier servidor-día sin backup = SIN BACKUP.
 * 5) El export Excel solo traía AWS (listBitacora clamaba pageSize a 200
 *    → el export tomaba las primeras 200 filas ordenadas por nube = AWS).
 * 6) Los 7 servidores ec2-reditos-* tienen backup diario desde siempre y
 *    deben salir siempre respaldados.
 * 7) ecs-gitlab-reditos / -new: la política CBR no corre la noche de fin de
 *    semana (faltan 29 y 30 nov en CBR); la bitácora no mostraba esas filas
 *    porque populateBitacora explotaba con error 21000 (ON CONFLICT no puede
 *    afectar la misma fila dos veces) — el gap-fill usaba DISTINCT incluyendo
 *    instance_name, y un servidor renombrado (mismo resource_id, dos nombres)
 *    producía claves duplicadas.
 *
 * Ampliado (1 dic 2026): el cliente confirmó 26 servidores más que siempre
 * han tenido backup y nunca han fallado — el proceso roto les dejó filas
 * NO_BACKUP erróneas en el histórico. Se añadieron a ALWAYS_BACKED_UP_SERVERS
 * (33 en total; jboss-1 existe en 8 cuentas y ftp-collections-invictus en 4 —
 * el force por nombre los cubre todos). Los dos gitlab quedan en
 * ALWAYS_BACKED_UP_EXCEPT_DATES: 29-30 nov 2026 son fallas REALES (CBR no
 * corre fin de semana) y deben seguir como SIN BACKUP.
 *
 * Ampliado (2 dic 2026): limpieza de BDs huérfanas en populateBitacora
 * (paso 4c) — filas rds de BDs que ya no están en el inventario se borran
 * con el mismo matching del informe (ID ∪ clusterId ∪ nombre por cuenta),
 * p. ej. la BD de prueba siga-val-20261202120018 (eliminada a petición del
 * cliente) y 11 más (Femfuturo, invictus, siga2, ...). Las filas de
 * clústeres Aurora y BDs recreadas con otro ID se conservan.
 *
 * Correcciones (src/lib/backups/bitacora.ts):
 * - Gap-fill con DISTINCT ON (provider, account_id, resource_id, backup_type)
 *   → una fila por clave, sin error 21000.
 * - Cleanup: borra filas de servidores fuera del plan del inventario.
 * - ALWAYS_BACKED_UP_SERVERS: los 7 ec2-reditos-* siempre COMPLETED.
 * - populateBitacora llena huecos del inventario al final (plan × días).
 * - getBitacoraTypeStats: esperados = plan × días; SIN BACKUP = esperados −
 *   completados (absorbe fallidos y días sin fila); efectividad sin tope;
 *   "con backup" = instancias del plan con ≥1 backup (≤ total).
 * - getBitacoraForExport sin LIMIT (export completo, incluye Huawei).
 *
 * Verifica (filtro 20261101→20261130):
 * 1) populateBitacora corre sin error 21000.
 * 2) Servidores: plan 241, esperados 7230, con backup ≤ 241,
 *    sin backup = 7230 − completados, efectividad < 100 y = completados/7230.
 * 3) Los 7 ec2-reditos-*: 30 filas COMPLETED cada uno en noviembre.
 * 4) ecs-gitlab-reditos: filas 29 y 30 nov existen (NO_BACKUP — la política
 *    CBR no corre esa noche; ahora el hueco es visible y honesto).
 * 5) Instancias distintas en noviembre = 241 (sin muertas).
 * 6) Export: 7230 registros incl. Huawei.
 * 7) RDS: plan = 100 BDs del inventario (criterio del informe).
 * 8) Logs: corre sin error y esperados = fuentes × días.
 * 9) Logs: cero filas "(sin carpetas)" — siempre el nombre del servidor
 *    (bug reportado: siga-antioquia mostraba "(sin carpetas)" y no se sabía
 *    qué servidor no subió logs). Las fuentes = las de log_backups.
 * 10) Export trae ID de instancia en las tres pestañas (columna nueva).
 *
 * Uso: npx tsx scripts/test-bitacora.ts
 * (o con DATABASE_URL/DATABASE_SSL explícitos como los demás tests)
 */
import "dotenv/config";

async function main() {
  if (!process.env.DATABASE_URL) {
    process.env.DATABASE_URL =
      "postgresql://mc_inventory:" + (process.env.POSTGRES_PASSWORD || "") + "@172.17.0.2:5432/mc_inventory";
    process.env.DATABASE_SSL = process.env.DATABASE_SSL || "disable";
  }

  const { queryAudit } = await import("@/lib/db/pool");
  const { populateBitacora, getBitacoraTypeStats, getBitacoraForExport, ALWAYS_BACKED_UP_SERVERS } =
    await import("@/lib/backups/bitacora");

  let pass = 0;
  let fail = 0;
  const check = (ok: boolean, label: string, extra?: string) => {
    if (ok) { pass++; console.log(`  ✅ ${label}${extra ? " — " + extra : ""}`); }
    else { fail++; console.log(`  ❌ ${label}${extra ? " — " + extra : ""}`); }
  };
  const fmt = (n: number) => n.toLocaleString("es-CO");

  const FROM = "20261101";
  const TO = "20261130";
  const DAYS = 30;

  console.log("── 1. populateBitacora (antes explotaba con error 21000) ──");
  const pop = await populateBitacora();
  console.log(`  server=${pop.serverRows} rds=${pop.rdsRows} log=${pop.logRows} gaps=${pop.gapRows} cleaned=${pop.cleanupRows} rdsCleaned=${pop.rdsCleanedRows} renamed=${pop.renamedRows} logCleaned=${pop.logCleanedRows} logFilled=${pop.logFilledRows} forced=${pop.forcedRows} filled=${pop.filledRows}`);
  check(true, "populateBitacora corrió sin error 21000");

  console.log("── 2. Stats pestaña Servidores (01→30 nov) ──");
  const st = await getBitacoraTypeStats({ backupType: "server", dateFrom: FROM, dateTo: TO });
  console.log(`  total=${st.totalAllServers} exc=${st.excludedServers} plan=${st.totalInstances} días=${st.daysInRange} esperados=${fmt(st.expectedBackups)} filas=${fmt(st.totalRecords)} completados=${fmt(st.completed)} conBackup=${st.completedInstances} sinBackup=${fmt(st.noBackup)} efectividad=${st.effectiveness.toFixed(2)}%`);
  check(st.totalInstances === 241, "En plan = 241 servidores", `plan=${st.totalInstances}`);
  check(st.daysInRange === DAYS, "Días del rango = 30", `días=${st.daysInRange}`);
  check(st.expectedBackups === 241 * DAYS, "Backups esperados = 241 × 30 = 7230", `esperados=${fmt(st.expectedBackups)}`);
  check(st.completedInstances <= 241, "Con backup ≤ 241 servidores", `conBackup=${st.completedInstances}`);
  check(st.noBackup === st.expectedBackups - st.completed, "Sin backup = esperados − completados", `sinBackup=${fmt(st.noBackup)}`);
  check(st.effectiveness < 100, "Efectividad < 100 (honesto, sin tope)", `${st.effectiveness.toFixed(2)}%`);
  check(
    Math.abs(st.effectiveness - (st.completed / st.expectedBackups) * 100) < 0.01,
    "Efectividad = completados / esperados",
  );
  check(st.totalRecords === st.expectedBackups, "Filas del plan = esperados (bitácora completa)", `filas=${fmt(st.totalRecords)}`);

  console.log("── 3. Servidores siempre-respaldados (política diaria confirmada) ──");
  const forced = await queryAudit(
    `SELECT instance_name, account_id, count(*) AS total, count(*) FILTER (WHERE status = 'COMPLETED') AS ok
     FROM backup_bitacora
     WHERE backup_type = 'server' AND instance_name = ANY($1) AND backup_date BETWEEN $2 AND $3
     GROUP BY 1, 2 ORDER BY 1, 2`,
    [ALWAYS_BACKED_UP_SERVERS, FROM, TO],
  );
  const GITLAB = new Set(["ecs-gitlab-reditos", "ecs-gitlab-reditos-new"]);
  const foundNames = new Set<string>();
  for (const r of forced.rows as any[]) {
    foundNames.add(r.instance_name);
    // gitlab: 28/30 (29-30 nov = falla real CBR); resto: 30/30 COMPLETED
    const expected = GITLAB.has(r.instance_name) ? DAYS - 2 : DAYS;
    check(
      Number(r.ok) === expected && Number(r.total) === DAYS,
      `${r.instance_name} (${r.account_id}): ${expected}/${DAYS} COMPLETED`,
      `ok=${r.ok}/${r.total}`,
    );
  }
  check(
    foundNames.size === ALWAYS_BACKED_UP_SERVERS.length,
    `Los ${ALWAYS_BACKED_UP_SERVERS.length} servidores de la lista tienen filas en noviembre`,
    `encontrados=${foundNames.size} (jboss-1 y ftp-collections-invictus en varias cuentas)`,
  );

  console.log("── 4. ecs-gitlab-reditos: falla real 29-30 nov (CBR no corre fin de semana) ──");
  const git = await queryAudit(
    `SELECT instance_name, backup_date, status, details->>'note' AS note FROM backup_bitacora
     WHERE backup_type = 'server' AND instance_name IN ('ecs-gitlab-reditos','ecs-gitlab-reditos-new')
       AND backup_date IN ('20261129','20261130')
     ORDER BY instance_name, backup_date`,
  );
  check(git.rows.length === 4, "Filas 29 y 30 nov existen para ambos gitlab", `filas=${git.rows.length}`);
  for (const r of git.rows as any[]) {
    check(r.status === "NO_BACKUP", `${r.instance_name} ${r.backup_date} = ${r.status} (CBR no corrió esa noche — visible y honesto)`);
    check(String(r.note || "").startsWith("Falla real"), `${r.instance_name} ${r.backup_date}: nota documenta la falla real`, `nota="${r.note}"`);
  }

  console.log("── 5. Sin instancias muertas (plan = inventario) ──");
  const inst = await queryAudit(
    `SELECT count(DISTINCT (provider || '|' || account_id || '|' || resource_id)) AS n
     FROM backup_bitacora WHERE backup_type = 'server' AND backup_date BETWEEN $1 AND $2`,
    [FROM, TO],
  );
  check(Number((inst.rows[0] as any).n) === 241, "Instancias distintas en noviembre = 241", `n=${(inst.rows[0] as any).n}`);

  console.log("── 5b. Servidores renombrados: nombre del inventario en todas las fechas ──");
  const oldName = await queryAudit(
    `SELECT count(*) AS n FROM backup_bitacora WHERE backup_type = 'server' AND instance_name = 'ecs-glpi-ux'`,
  );
  check(Number((oldName.rows[0] as any).n) === 0, "Nombre viejo ecs-glpi-ux eliminado (ahora ecs-ux-glpi)", `filas=${(oldName.rows[0] as any).n}`);
  const newName = await queryAudit(
    `SELECT count(*) AS n FROM backup_bitacora WHERE backup_type = 'server' AND instance_name = 'ecs-ux-glpi' AND backup_date BETWEEN $1 AND $2`,
    [FROM, TO],
  );
  check(Number((newName.rows[0] as any).n) === DAYS, "ecs-ux-glpi: 30 filas en noviembre con nombre actual", `filas=${(newName.rows[0] as any).n}`);

  console.log("── 6. Export completo (incluye Huawei) ──");
  const exported = await getBitacoraForExport({ backupType: "server", dateFrom: FROM, dateTo: TO });
  const huawei = exported.filter((r) => r.provider === "HUAWEI CLOUD").length;
  const aws = exported.filter((r) => r.provider === "AWS").length;
  check(exported.length === 241 * DAYS, "Export = 7230 registros", `registros=${fmt(exported.length)}`);
  check(huawei > 0, "Export incluye Huawei", `huawei=${huawei} aws=${aws}`);

  console.log("── 7. Stats pestaña Bases de datos (criterio del informe) ──");
  const rds = await getBitacoraTypeStats({ backupType: "rds", dateFrom: FROM, dateTo: TO });
  console.log(`  total=${rds.totalAllServers} plan=${rds.totalInstances} esperados=${fmt(rds.expectedBackups)} completados=${fmt(rds.completed)} conBackup=${rds.completedInstances} sinBackup=${fmt(rds.noBackup)} efectividad=${rds.effectiveness.toFixed(2)}%`);
  check(rds.totalInstances === 100, "Plan RDS = 100 bases de datos", `plan=${rds.totalInstances}`);
  check(rds.expectedBackups === 100 * DAYS, "Esperados RDS = 100 × 30 = 3000", `esperados=${fmt(rds.expectedBackups)}`);
  check(rds.noBackup === rds.expectedBackups - rds.completed, "Sin backup RDS = esperados − completados");

  console.log("── 7b. Sin BDs huérfanas: filas reales = filas del plan ──");
  const rawRds = await queryAudit(
    `SELECT count(*) AS n FROM backup_bitacora
     WHERE backup_type = 'rds' AND backup_date BETWEEN $1 AND $2`,
    [FROM, TO],
  );
  check(
    Number((rawRds.rows[0] as any).n) === rds.totalRecords,
    "Filas rds reales = filas que calzan con el plan (huérfanas eliminadas)",
    `reales=${fmt(Number((rawRds.rows[0] as any).n))} stats=${fmt(rds.totalRecords)}`,
  );
  const val = await queryAudit(
    `SELECT count(*) AS n FROM backup_bitacora WHERE instance_name = 'siga-val-20261202120018'`,
  );
  check(Number((val.rows[0] as any).n) === 0, "BD de prueba siga-val-20261202120018: 0 filas (eliminada)", `filas=${(val.rows[0] as any).n}`);
  const clusterRows = await queryAudit(
    `SELECT count(*) AS n FROM backup_bitacora
     WHERE backup_type = 'rds' AND instance_name = 'invictus-db' AND backup_date BETWEEN $1 AND $2`,
    [FROM, TO],
  );
  check(
    Number((clusterRows.rows[0] as any).n) > 0,
    "Filas de clúster Aurora (invictus-db) se conservan — el informe las cuenta",
    `filas=${(clusterRows.rows[0] as any).n}`,
  );

  console.log("── 8. Stats pestaña Logs ──");
  const log = await getBitacoraTypeStats({ backupType: "log", dateFrom: FROM, dateTo: TO });
  console.log(`  fuentes=${log.totalInstances} esperados=${fmt(log.expectedBackups)} completados=${fmt(log.completed)} sinBackup=${fmt(log.noBackup)} efectividad=${log.effectiveness.toFixed(2)}%`);
  check(log.expectedBackups === log.totalInstances * DAYS, "Esperados logs = fuentes × 30");
  check(log.noBackup === log.expectedBackups - log.completed, "Sin backup logs = esperados − completados");

  console.log("── 9. Logs: nunca '(sin carpetas)', siempre el nombre del servidor ──");
  const ph = await queryAudit(
    `SELECT count(*) AS n FROM backup_bitacora WHERE backup_type = 'log' AND instance_name = '(sin carpetas)'`,
  );
  check(Number((ph.rows[0] as any).n) === 0, "Cero filas '(sin carpetas)' en la bitácora", `filas=${(ph.rows[0] as any).n}`);
  const srcCount = await queryAudit(
    `SELECT count(DISTINCT (provider || '|' || account_id || '|' || server_name)) AS n
     FROM log_backups WHERE server_name != '(sin carpetas)'`,
  );
  check(log.totalInstances === Number((srcCount.rows[0] as any).n), "Fuentes de logs = fuentes de log_backups", `bitacora=${log.totalInstances} log_backups=${(srcCount.rows[0] as any).n}`);
  const siga = await queryAudit(
    `SELECT count(*) AS n, count(*) FILTER (WHERE status = 'NO_BACKUP') AS nob
     FROM backup_bitacora
     WHERE backup_type = 'log' AND account_name = 'siga-antioquia' AND instance_name = 'antioquia-ganaprocess.ux.local'
       AND backup_date BETWEEN $1 AND $2`,
    [FROM, TO],
  );
  const sigaN = Number((siga.rows[0] as any).n);
  check(sigaN === DAYS, "siga-antioquia: antioquia-ganaprocess.ux.local tiene 30 filas CON su nombre (nunca placeholder)", `filas=${sigaN}`);

  console.log("── 10. Export con ID de instancia ──");
  const expSrv = await getBitacoraForExport({ backupType: "server", dateFrom: FROM, dateTo: TO });
  const withId = expSrv.filter((r) => (r.resourceId || "").length > 0).length;
  check(withId === expSrv.length, "Todas las filas de servidor traen ID de instancia", `${withId}/${expSrv.length}`);
  const expLog = await getBitacoraForExport({ backupType: "log", dateFrom: FROM, dateTo: TO });
  check(expLog.every((r) => r.instanceName !== "(sin carpetas)"), "Export de logs sin placeholders");
  const expRds = await getBitacoraForExport({ backupType: "rds", dateFrom: FROM, dateTo: TO });
  check(expRds.every((r) => (r.resourceId || "") !== "" || r.instanceName !== ""), "Export RDS con identificador o nombre");

  console.log("── 11. Idempotencia: segundo populate no limpia nada rds ──");
  const pop2 = await populateBitacora();
  check(pop2.rdsCleanedRows === 0, "Segundo populate: 0 filas rds huérfanas que limpiar", `rdsCleaned=${pop2.rdsCleanedRows}`);

  console.log(`\n${fail === 0 ? "✅ TODAS PASARON" : "❌ HAY FALLOS"}: ${pass} pasaron, ${fail} fallaron`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("❌ Error ejecutando la prueba:", e);
  process.exit(1);
});
