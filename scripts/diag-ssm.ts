/**
 * Diagnóstico del módulo de Comandos (3 dic 2026).
 *
 * Bug reportado: no todos los servidores con SSM aparecen en el listado
 * (p. ej. siga-antioquia: jboss-1 y jboss-3 no aparecen pese a que el SSM
 * les funciona desde AWS).
 *
 * Hipótesis: getAWSEC2Inventory llama DescribeInstanceInformation SIN
 * paginación — solo toma la primera página (~10 instancias por cuenta) y
 * el resto queda con ssmManaged=false en el inventario.
 *
 * Este script lo comprueba contra la cuenta siga-antioquia:
 * 1) Página 1 sin NextToken (lo que hace el código actual).
 * 2) Todas las páginas (NextToken loop).
 * 3) PingStatus de cada instancia (para decidir si el flag debe exigir
 *    PingStatus=Online) y si jboss-1/jboss-3 aparecen.
 *
 * Uso: npx tsx scripts/diag-ssm.ts [índice de cuenta AWS_ACCOUNT_n_, default 32]
 */
import "dotenv/config";
import { SSMClient, DescribeInstanceInformationCommand } from "@aws-sdk/client-ssm";
import { resolveSecret } from "@/lib/secrets/crypto";

async function main() {
  const idx = process.argv[2] || "32";
  const accountId = process.env[`AWS_ACCOUNT_${idx}_ID`];
  const accountName = process.env[`AWS_ACCOUNT_${idx}_NAME`];
  const accessKey = resolveSecret(process.env[`AWS_ACCOUNT_${idx}_ACCESS_KEY`], { label: `AWS_ACCOUNT_${idx}_ACCESS_KEY` });
  const secretKey = resolveSecret(process.env[`AWS_ACCOUNT_${idx}_SECRET_KEY`], { label: `AWS_ACCOUNT_${idx}_SECRET_KEY` });
  const region = process.env.AWS_REGION || "us-east-1";
  if (!accountId || !accessKey || !secretKey) {
    console.error(`Cuenta AWS_ACCOUNT_${idx}_ no configurada`);
    process.exit(1);
  }

  const ssm = new SSMClient({
    region,
    credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
  });

  // 1. Lo que hace el código actual: una sola llamada, sin NextToken
  const first = await ssm.send(new DescribeInstanceInformationCommand({}));
  const firstList = first.InstanceInformationList || [];
  console.log(`── ${accountName} (${accountId}) región ${region}`);
  console.log(`Página 1 (código actual): ${firstList.length} instancias | NextToken: ${first.NextToken ? "SÍ — HAY MÁS PÁGINAS" : "no"}`);

  // 2. Con paginación completa
  const all: any[] = [];
  let token: string | undefined | null = first.NextToken;
  all.push(...firstList);
  let page = 1;
  while (token) {
    page++;
    const res: { InstanceInformationList?: any[]; NextToken?: string } = await ssm.send(
      new DescribeInstanceInformationCommand({ NextToken: token }),
    );
    all.push(...(res.InstanceInformationList || []));
    token = res.NextToken;
  }
  console.log(`Con paginación (${page} página(s)): ${all.length} instancias`);

  // 3. PingStatus
  const ping: Record<string, number> = {};
  for (const i of all) ping[i.PingStatus || "?"] = (ping[i.PingStatus || "?"] || 0) + 1;
  console.log(`PingStatus: ${JSON.stringify(ping)}`);

  const ids = new Set(all.map((i) => i.InstanceId));
  const firstIds = new Set(firstList.map((i) => i.InstanceId));
  console.log("\n── Instancias (ID | PingStatus | ¿en página 1?):");
  for (const i of all) {
    console.log(`  ${i.InstanceId} | ${i.PingStatus} | ${firstIds.has(i.InstanceId) ? "página 1" : "SOLO con paginación"}`);
  }

  // Los jboss del reporte del usuario
  console.log("\n── Los jboss del reporte:");
  for (const [name, id] of [
    ["jboss-1", "i-0f9b00411e09ca02c"],
    ["jboss-2", "i-029e3bde12ee3e4a8"],
    ["jboss-3", "i-09c9d0a1bdd7f246c"],
    ["jboss-4", "i-08710a846a40b095c"],
  ] as const) {
    const enPagina1 = firstIds.has(id);
    const enTodas = ids.has(id);
    console.log(`  ${name}: ${enTodas ? (enPagina1 ? "aparece en página 1 (por eso el módulo lo lista)" : "SOLO aparece con paginación — hoy el módulo NO lo lista") : "no registrado en SSM"}`);
  }
}

main().catch((e) => {
  console.error("❌ Error:", e instanceof Error ? e.message : e);
  process.exit(1);
});
