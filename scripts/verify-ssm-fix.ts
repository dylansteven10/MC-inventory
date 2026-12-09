/**
 * Verificación del fix de paginación SSM (3 dic 2026).
 *
 * Ejecuta getAWSEC2Inventory REAL (el código del módulo de Comandos)
 * contra siga-antioquia y comprueba que las 22 instancias SSM quedan
 * con ssmManaged=true (antes solo 10 — primera página).
 *
 * Uso: npx tsx scripts/verify-ssm-fix.ts [índice de cuenta, default 32]
 */
import "dotenv/config";
import { resolveSecret } from "@/lib/secrets/crypto";
import { getAWSEC2Inventory } from "@/lib/aws/ec2";

async function main() {
  const idx = process.argv[2] || "32";
  const id = process.env[`AWS_ACCOUNT_${idx}_ID`] || "";
  const name = process.env[`AWS_ACCOUNT_${idx}_NAME`] || "";
  const accessKeyId = resolveSecret(process.env[`AWS_ACCOUNT_${idx}_ACCESS_KEY`], { label: `AWS_ACCOUNT_${idx}_ACCESS_KEY` });
  const secretAccessKey = resolveSecret(process.env[`AWS_ACCOUNT_${idx}_SECRET_KEY`], { label: `AWS_ACCOUNT_${idx}_SECRET_KEY` });
  const region = process.env.AWS_REGION || "us-east-1";

  const inventory = await getAWSEC2Inventory({
    name,
    id,
    accessKeyId,
    secretAccessKey,
    region,
    regions: [region],
  });

  const ssm = inventory.filter((i: any) => i.ssmManaged);
  console.log(`── ${name}: ${inventory.length} EC2, ${ssm.length} con ssmManaged=true`);
  for (const item of inventory as any[]) {
    console.log(`  ${item.name} | ${item.id} | ssmManaged=${!!item.ssmManaged} | ${item.status}`);
  }
  const ids = new Set(ssm.map((i: any) => i.id));
  console.log("\n── Los jboss del reporte:");
  for (const [n, i] of [
    ["jboss-1", "i-0f9b00411e09ca02c"],
    ["jboss-2", "i-029e3bde12ee3e4a8"],
    ["jboss-3", "i-09c9d0a1bdd7f246c"],
    ["jboss-4", "i-08710a846a40b095c"],
  ] as const) {
    console.log(`  ${n}: ${ids.has(i) ? "✅ ssmManaged=true — aparece en Comandos" : "❌ ssmManaged=false"}`);
  }
}

main().catch((e) => {
  console.error("❌ Error:", e instanceof Error ? e.message : e);
  process.exit(1);
});
