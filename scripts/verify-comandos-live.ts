/**
 * Verificación post-deploy del módulo de Comandos (3 dic 2026).
 *
 * Tras desplegar y refrescar el inventario, comprueba contra la API real:
 * 1) jboss-1..4 de siga-antioquia con ssmManaged=true (el bug del reporte)
 * 2) Total SSM por cuenta (la paginación ya no recorta a la primera página)
 * 3) Sin uniqueKey duplicados en el inventario (S3/CloudFront globales
 *    duplicados por región corregidos)
 * 4) Sin S3/CloudFront duplicados por cuenta multi-región
 *
 * Requiere sesión autenticada: usa el cookie jar /tmp/opencode/auth.jar
 * Uso: npx tsx scripts/verify-comandos-live.ts [base_url]
 */
import fs from "fs";

const BASE = process.argv[2] || "http://localhost:3000";
const JAR = "/tmp/opencode/auth.jar";

function cookieHeader(): string {
  try {
    return fs
      .readFileSync(JAR, "utf8")
      .split("\n")
      .map((l) => l.replace(/^#HttpOnly_/, ""))
      .filter((l) => l && !l.startsWith("#"))
      .map((l) => l.split("\t").slice(-2).join("="))
      .join("; ");
  } catch {
    return "";
  }
}

async function main() {
  const cookies = cookieHeader();
  if (!cookies) {
    console.error("No hay cookie jar en /tmp/opencode/auth.jar — autentícate primero");
    process.exit(1);
  }

  const res = await fetch(`${BASE}/api/inventory`, { headers: { cookie: cookies } });
  if (!res.ok) {
    console.error(`❌ /api/inventory respondió ${res.status}`);
    process.exit(1);
  }
  const json = (await res.json()) as { data?: any[] };
  const items = json.data || [];

  const checks: Array<[string, boolean]> = [];
  console.log(`Inventario: ${items.length} ítems\n`);

  // 1) Los jboss del reporte
  const siga = items.filter((i) => i.accountName === "siga-antioquia" && i.service === "EC2");
  for (const [name, id] of [
    ["jboss-1", "i-0f9b00411e09ca02c"],
    ["jboss-2", "i-029e3bde12ee3e4a8"],
    ["jboss-3", "i-09c9d0a1bdd7f246c"],
    ["jboss-4", "i-08710a846a40b095c"],
  ] as const) {
    const item = siga.find((i) => i.id === id);
    checks.push([`siga-antioquia ${name} (${id}): presente y ssmManaged=true`, !!item && !!item.ssmManaged]);
    console.log(`  ${name}: ${item ? `ssmManaged=${!!item.ssmManaged}` : "❌ NO ESTÁ"}`);
  }

  // 2) SSM por cuenta — ninguna cuenta "recortada" a ~10
  const ec2 = items.filter((i) => i.provider === "AWS" && i.service === "EC2");
  const ssm = ec2.filter((i) => i.ssmManaged);
  const byAccount: Record<string, { total: number; ssm: number }> = {};
  for (const i of ec2) {
    byAccount[i.accountName] = byAccount[i.accountName] || { total: 0, ssm: 0 };
    byAccount[i.accountName].total++;
    if (i.ssmManaged) byAccount[i.accountName].ssm++;
  }
  console.log(`\nEC2: ${ec2.length} | con SSM: ${ssm.length} | sin SSM: ${ec2.length - ssm.length}`);
  const sigaStats = byAccount["siga-antioquia"];
  checks.push([
    `siga-antioquia: 22 EC2 con SSM de 23 (antes 10)`,
    !!sigaStats && sigaStats.ssm === 22 && sigaStats.total === 23,
  ]);
  checks.push([`Total SSM > 136 (antes 136; la paginación suma)`, ssm.length > 136]);

  // 3) uniqueKey duplicados
  const keys = new Map<string, number>();
  for (const i of items) {
    const k = i.uniqueKey || "";
    keys.set(k, (keys.get(k) || 0) + 1);
  }
  const dupes = Array.from(keys.entries()).filter(([k, n]) => k && n > 1);
  console.log(`\nuniqueKey duplicados: ${dupes.length}${dupes.length ? " (ej: " + dupes.slice(0, 3).map(([k, n]) => `${k}×${n}`).join(", ") + ")" : ""}`);
  checks.push([`0 uniqueKey duplicados en el inventario`, dupes.length === 0]);

  // 4) S3/CloudFront: un solo ítem por recurso en cuentas multi-región
  for (const svc of ["S3", "CloudFront"]) {
    const svcItems = items.filter((i) => i.service === svc);
    const ids = new Map<string, number>();
    for (const i of svcItems) ids.set(`${i.accountId}:${i.id}`, (ids.get(`${i.accountId}:${i.id}`) || 0) + 1);
    const svcDupes = Array.from(ids.entries()).filter(([, n]) => n > 1);
    checks.push([`${svc}: 0 recursos duplicados (antes S3×308/CloudFront×134)`, svcDupes.length === 0]);
  }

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
  console.error("❌", e instanceof Error ? e.message : e);
  process.exit(1);
});
