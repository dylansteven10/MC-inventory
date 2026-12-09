/**
 * Prueba del matching de servidores renombrados en el informe de logs:
 * ec2-autorizador-cauca-grupo/ux → ec2-acertemos-autorizador-1/2.
 *
 * 1) Genera el informe para 20261123 y verifica que los nombres viejos
 *    salgan como RENOMBRADO (no SIN BACKUP) apuntando al nombre nuevo.
 * 2) Verifica la persistencia en log_server_renames.
 * 3) Genera de nuevo y verifica que el roster ya espera el nombre nuevo
 *    (sin filas del nombre viejo, cobertura 100%).
 */
import "dotenv/config";

async function main() {
  process.env.DATABASE_URL =
    process.env.DATABASE_URL_OVERRIDE ||
    "postgresql://mc_inventory:" + (process.env.POSTGRES_PASSWORD || "") + "@172.17.0.2:5432/mc_inventory";
  process.env.DATABASE_SSL = "disable";

  const fs = await import("node:fs");
  const { generateLogsInformeData, generateLogsEmailHtml } = await import("@/lib/email/informe-logs");
  const { queryAudit } = await import("@/lib/db/pool");

  const day = {
    ymd: "20261123",
    startISO: "2026-11-23T05:00:00.000Z",
    endISO: "2026-11-24T05:00:00.000Z",
    label: "23 de noviembre de 2026",
  };

  console.log("=== RUN 1: generación para 20261123 (detección del renombre) ===");
  const data1 = await generateLogsInformeData(day);

  const awsCauca1 = data1.aws.accounts.find((a) => a.accountId === "493947253495");
  if (!awsCauca1) throw new Error("No se encontró la cuenta siga-cauca en el informe");
  console.log(`Cuenta ${awsCauca1.accountName}: tracked=${awsCauca1.serversTracked} ok=${awsCauca1.serversOk} renamed=${awsCauca1.serversRenamed} missing=${awsCauca1.serversMissing} cobertura=${awsCauca1.coveragePct}%`);
  for (const s of awsCauca1.dates[0].servers) {
    if (/autorizador|acertemos/.test(s.serverName)) {
      console.log(`  [${s.coverage}] ${s.serverName}${s.renamedTo ? " → " + s.renamedTo : ""} | ${s.status} | ${s.sizeBytes} B`);
    }
  }

  const old1 = awsCauca1.dates[0].servers.find((s) => s.serverName === "ec2-autorizador-cauca-grupo");
  const old2 = awsCauca1.dates[0].servers.find((s) => s.serverName === "ec2-autorizador-cauca-ux");
  const new1 = awsCauca1.dates[0].servers.find((s) => s.serverName === "ec2-acertemos-autorizador-1");
  const new2 = awsCauca1.dates[0].servers.find((s) => s.serverName === "ec2-acertemos-autorizador-2");

  const checks: Array<[string, boolean]> = [
    ["ec2-autorizador-cauca-grupo aparece en el informe", !!old1],
    ["ec2-autorizador-cauca-grupo está RENAMED (no MISSING)", old1?.coverage === "RENAMED"],
    ["ec2-autorizador-cauca-grupo → ec2-acertemos-autorizador-1", old1?.renamedTo === "ec2-acertemos-autorizador-1"],
    ["ec2-autorizador-cauca-ux está RENAMED (no MISSING)", old2?.coverage === "RENAMED"],
    ["ec2-autorizador-cauca-ux → ec2-acertemos-autorizador-2", old2?.renamedTo === "ec2-acertemos-autorizador-2"],
    ["ec2-acertemos-autorizador-1 OK", new1?.coverage === "OK"],
    ["ec2-acertemos-autorizador-2 OK", new2?.coverage === "OK"],
    ["Cuenta sin servidores MISSING", awsCauca1.serversMissing === 0],
    ["Cuenta con 2 renombrados", awsCauca1.serversRenamed === 2],
    ["globalSummary.renamedServers = 2", data1.globalSummary.renamedServers === 2],
    ["globalSummary.missingServers = 0", data1.globalSummary.missingServers === 0],
    ["globalSummary.coveragePct = 100", data1.globalSummary.coveragePct === 100],
    ["recentRenames incluye los 2 renombres", data1.recentRenames.length >= 2],
  ];

  const persisted = await queryAudit(`SELECT old_name, new_name, account_name FROM log_server_renames ORDER BY old_name`);
  console.log("\nlog_server_renames persistido:");
  for (const r of persisted.rows) console.log(`  ${r.old_name} → ${r.new_name} (${r.account_name})`);
  checks.push(["Renombres persistidos en la tabla (2)", persisted.rows.length === 2]);

  console.log("\n=== RUN 2: regeneración (roster ya espera el nombre nuevo) ===");
  const data2 = await generateLogsInformeData(day);
  const awsCauca2 = data2.aws.accounts.find((a) => a.accountId === "493947253495")!;
  console.log(`Cuenta ${awsCauca2.accountName}: tracked=${awsCauca2.serversTracked} ok=${awsCauca2.serversOk} renamed=${awsCauca2.serversRenamed} missing=${awsCauca2.serversMissing} cobertura=${awsCauca2.coveragePct}%`);
  const oldRows2 = awsCauca2.dates[0].servers.filter((s) => /cauca-grupo|cauca-ux/.test(s.serverName));
  checks.push(["Nombres viejos ya no aparecen en run 2", oldRows2.length === 0]);
  checks.push(["Run 2 sin missing en siga-cauca", awsCauca2.serversMissing === 0]);
  checks.push(["Run 2 cobertura 100%", awsCauca2.coveragePct === 100]);
  checks.push(["Run 2 recentRenames documenta los renombres", data2.recentRenames.length >= 2]);

  fs.writeFileSync("/tmp/opencode/informe-logs-renamed.html", generateLogsEmailHtml(data1));
  const html = generateLogsEmailHtml(data2);
  fs.writeFileSync("/tmp/opencode/informe-logs-converged.html", html);
  checks.push(["HTML run 2 contiene badge RENOMBRADO en renombres recientes", html.includes("Renombres de servidores detectados")]);

  console.log("\n=== RESULTADO ===");
  let ok = true;
  for (const [name, passed] of checks) {
    console.log(`${passed ? "✓" : "✗ FALLO"} ${name}`);
    if (!passed) ok = false;
  }
  console.log(ok ? "\nTODO OK" : "\nHAY FALLOS");
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
