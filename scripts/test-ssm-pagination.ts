/**
 * Prueba de regresión del módulo de Comandos — paginación SSM (3 dic 2026).
 *
 * Bug reportado: servidores con SSM funcionando no aparecían en el listado
 * de ejecución (siga-antioquia: filtrando "jboss" solo salían jboss-2 y
 * jboss-4; jboss-1 y jboss-3 funcionan por SSM pero ni aparecían).
 *
 * Causa raíz: getAWSEC2Inventory llamaba DescribeInstanceInformation SIN
 * recorrer el NextToken — SSM devuelve ~10 instancias por página, así que
 * solo la primera página quedaba con ssmManaged=true y el resto
 * desaparecía del módulo aunque el agente estuviera Online.
 *
 * La corrección (src/lib/aws/ec2.ts) recorre TODAS las páginas de:
 * - DescribeInstanceInformation (SSM)
 * - DescribeInstances (EC2)
 * - DescribeSecurityGroups
 *
 * Verifica (contra AWS real):
 * 1) siga-antioquia: >10 instancias con ssmManaged=true (la página 1 trae
 *    exactamente 10 — más de 10 prueba que la paginación funciona)
 * 2) Los 4 jboss del reporte (jboss-1..4) todos con ssmManaged=true
 * 3) El conjunto de IDs ssmManaged del inventario == conjunto de una
 *    consulta SSM directa paginada (cero pérdidas)
 * 4) La instancia detenida (ec2-site-media) queda ssmManaged=false
 * 5) siga-antioquia: 23 EC2 en el inventario (paginación de DescribeInstances)
 * 6) invictus-antioquia us-west-2: el inventario trae las instancias de esa
 *    región y ftp-collections-invictus con ssmManaged=true (la región viaja
 *    en el ítem — el API de ejecución la usa para crear el cliente SSM)
 */
import "dotenv/config";
import { SSMClient, DescribeInstanceInformationCommand } from "@aws-sdk/client-ssm";
import { resolveSecret } from "@/lib/secrets/crypto";
import { getAWSEC2Inventory } from "@/lib/aws/ec2";
import { enrichRegion } from "@/lib/inventory/enrichRegion";
import type { AWSAccount } from "@/lib/aws/accounts";

function buildAccount(idx: string, regionOverride?: string): AWSAccount {
  const region = regionOverride || process.env.AWS_REGION || "us-east-1";
  return {
    name: process.env[`AWS_ACCOUNT_${idx}_NAME`] || "",
    id: process.env[`AWS_ACCOUNT_${idx}_ID`] || "",
    accessKeyId: resolveSecret(process.env[`AWS_ACCOUNT_${idx}_ACCESS_KEY`], { label: `AWS_ACCOUNT_${idx}_ACCESS_KEY` }),
    secretAccessKey: resolveSecret(process.env[`AWS_ACCOUNT_${idx}_SECRET_KEY`], { label: `AWS_ACCOUNT_${idx}_SECRET_KEY` }),
    region,
    regions: [region],
  };
}

async function listSsmInstanceIds(account: AWSAccount): Promise<string[]> {
  const ssm = new SSMClient({
    region: account.region,
    credentials: { accessKeyId: account.accessKeyId, secretAccessKey: account.secretAccessKey },
  });

  const ids: string[] = [];
  let nextToken: string | undefined;
  do {
    const page = await ssm.send(new DescribeInstanceInformationCommand({ NextToken: nextToken }));
    for (const info of page.InstanceInformationList || []) {
      if (info.InstanceId) ids.push(info.InstanceId);
    }
    nextToken = page.NextToken;
  } while (nextToken);

  return ids;
}

async function main() {
  const checks: Array<[string, boolean]> = [];

  // ── siga-antioquia (cuenta 32) ──
  const siga = buildAccount("32");
  const sigaInventory = (await getAWSEC2Inventory(siga)) as any[];
  const sigaSsm = sigaInventory.filter((i) => i.ssmManaged);
  const sigaSsmIds = new Set(sigaSsm.map((i) => i.id));

  console.log("=== Módulo de Comandos — paginación SSM ===\n");
  console.log(`siga-antioquia: ${sigaInventory.length} EC2, ${sigaSsm.length} con ssmManaged=true`);

  const jboss = [
    ["jboss-1", "i-0f9b00411e09ca02c"],
    ["jboss-2", "i-029e3bde12ee3e4a8"],
    ["jboss-3", "i-09c9d0a1bdd7f246c"],
    ["jboss-4", "i-08710a846a40b095c"],
  ] as const;
  for (const [name, id] of jboss) {
    const item = sigaInventory.find((i) => i.id === id);
    console.log(`  ${name}: ${item ? `ssmManaged=${!!item.ssmManaged}` : "NO ESTÁ EN EL INVENTARIO"}`);
  }

  checks.push(["siga-antioquia: >10 instancias SSM (paginación activa; página 1 = 10)", sigaSsm.length > 10]);
  for (const [name, id] of jboss) {
    checks.push([`siga-antioquia: ${name} (${id}) ssmManaged=true`, sigaSsmIds.has(id)]);
  }

  // Consulta SSM directa paginada: cero pérdidas frente al inventario
  const directIds = new Set(await listSsmInstanceIds(siga));
  const missingInInventory = Array.from(directIds).filter((id) => !sigaSsmIds.has(id));
  const extraInInventory = Array.from(sigaSsmIds).filter((id) => !directIds.has(id));
  console.log(`  SSM directo: ${directIds.size} instancias | faltan en inventario: ${missingInInventory.length} | sobran: ${extraInInventory.length}`);
  checks.push(["siga-antioquia: inventario SSM == consulta SSM directa (0 faltantes)", missingInInventory.length === 0]);
  checks.push(["siga-antioquia: sin SSM fantasma en el inventario (0 sobrantes)", extraInInventory.length === 0]);

  const stopped = sigaInventory.find((i) => i.id === "i-046e659946f8a17f4");
  checks.push([
    "siga-antioquia: ec2-site-media (detenida) queda ssmManaged=false",
    !!stopped && stopped.status === "stopped" && !stopped.ssmManaged,
  ]);
  checks.push(["siga-antioquia: 23 EC2 en el inventario (paginación DescribeInstances)", sigaInventory.length === 23]);

  // ── invictus-antioquia us-west-2 (cuenta 10, multi-región) ──
  // El pipeline real aplica enrichRegion() tras el colector: deriva la
  // región del availabilityZone. El API de Comandos usa item.region para
  // crear el cliente SSM en la región correcta.
  const oregon = buildAccount("10", "us-west-2");
  const oregonInventory = (await getAWSEC2Inventory(oregon)) as any[];
  enrichRegion(oregonInventory);
  const ftp = oregonInventory.find((i) => i.id === "i-044a004b21e826461");
  console.log(`\ninvictus-antioquia (us-west-2): ${oregonInventory.length} EC2`);
  for (const item of oregonInventory) {
    console.log(`  ${item.name} | ${item.id} | region=${item.region} | ssmManaged=${!!item.ssmManaged}`);
  }
  checks.push(["invictus-antioquia us-west-2: ítems con region=us-west-2", oregonInventory.length > 0 && oregonInventory.every((i) => i.region === "us-west-2")]);
  checks.push(["invictus-antioquia us-west-2: ftp-collections-invictus ssmManaged=true", !!ftp && !!ftp.ssmManaged]);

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
