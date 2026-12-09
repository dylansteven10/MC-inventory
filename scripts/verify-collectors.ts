/**
 * Verificación de la paginación en los colectores AWS (3 dic 2026).
 *
 * Tras corregir la paginación de todos los colectores (SSM, EC2, SG, RDS,
 * Lambda, DynamoDB, CloudFront, VPC, Subnet, ELB, ECS, EKS, ElastiCache,
 * API Gateway, DocumentDB), este script ejecuta los colectores REALES contra
 * un par de cuentas y compara los conteos con el cache actual: la paginación
 * solo puede sumar ítems, nunca restarlos.
 *
 * Uso: npx tsx scripts/verify-collectors.ts
 */
import "dotenv/config";
import { resolveSecret } from "@/lib/secrets/crypto";
import type { AWSAccount } from "@/lib/aws/accounts";
import fs from "fs";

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

async function main() {
  const raw = JSON.parse(fs.readFileSync("data/inventory-cache.json", "utf8"));
  const cache = (Array.isArray(raw) ? raw : raw.data || []) as any[];

  const cacheCount = (service: string, accountId: string) =>
    new Set(
      cache
        .filter((i) => i.service === service && i.accountId === accountId)
        .map((i) => i.id),
    ).size;

  // invictus-antioquia (10): multi-región (us-east-1 + us-west-2) — lambda 45,
  // cloudfront 70, ELB, ECS... El cache suma ambas regiones.
  const invictusEast = buildAccount("10", "us-east-1");
  const invictusWest = buildAccount("10", "us-west-2");
  // siga-antioquia (32): RDS (5 en cache)
  const siga = buildAccount("32");

  const results: Array<[string, string, number, number, boolean]> = [];

  const run = async (label: string, account: AWSAccount, fn: (a: AWSAccount) => Promise<any[]>, service: string) => {
    try {
      const items = await fn(account);
      const now = new Set(items.map((i) => i.id)).size;
      const before = cacheCount(service, account.id);
      const ok = now >= before;
      results.push([label, account.name, before, now, ok]);
      console.log(`${ok ? "✓" : "✗"} ${label} [${account.name}]: cache únicos=${before} → ahora=${now}`);
    } catch (e) {
      console.log(`✗ ${label} [${account.name}]: ERROR ${e instanceof Error ? e.message : e}`);
      results.push([label, account.name, -1, -1, false]);
    }
  };

  // Multi-región: el colector real expande la cuenta por región y suma; el
  // cache contiene los ítems de ambas regiones.
  const runMultiRegion = async (label: string, accounts: AWSAccount[], fn: (a: AWSAccount) => Promise<any[]>, service: string) => {
    try {
      const batches = await Promise.all(accounts.map((a) => fn(a)));
      const items = batches.flat();
      const now = new Set(items.map((i) => i.id)).size;
      const before = cacheCount(service, accounts[0].id);
      const ok = now >= before;
      results.push([label, accounts[0].name, before, now, ok]);
      console.log(`${ok ? "✓" : "✗"} ${label} [${accounts[0].name} ${accounts.map((a) => a.region).join("+")}]: cache únicos=${before} → ahora=${now}`);
    } catch (e) {
      console.log(`✗ ${label} [${accounts[0].name}]: ERROR ${e instanceof Error ? e.message : e}`);
      results.push([label, accounts[0].name, -1, -1, false]);
    }
  };

  const { getAWSRDSInventory } = await import("@/lib/aws/rds");
  const { getAWSLambdaInventory } = await import("@/lib/aws/lambda");
  const { getAWSCloudFrontInventory } = await import("@/lib/aws/cloudfront");
  const { getAWSVPCInventory } = await import("@/lib/aws/vpc");
  const { getAWSSubnetInventory } = await import("@/lib/aws/subnet");
  const { getAWSELBInventory } = await import("@/lib/aws/elb");
  const { getAWSECSInventory } = await import("@/lib/aws/ecs");
  const { getAWSEKSInventory } = await import("@/lib/aws/eks");
  const { getAWSElastiCacheInventory } = await import("@/lib/aws/elasticache");
  const { getAWSAPIGatewayInventory } = await import("@/lib/aws/apigateway");
  const { getAWSDocumentDBInventory } = await import("@/lib/aws/documentdb");
  const { getAWSDynamoDBInventory } = await import("@/lib/aws/dynamodb");

  console.log("=== Verificación de colectores con paginación (>= conteo del cache) ===\n");

  const invictusRegions = [invictusEast, invictusWest];

  await run("RDS", siga, getAWSRDSInventory, "RDS");
  await run("DocumentDB", siga, getAWSDocumentDBInventory, "DocumentDB");
  await runMultiRegion("Lambda", invictusRegions, getAWSLambdaInventory, "Lambda");
  await runMultiRegion("CloudFront", [invictusEast], getAWSCloudFrontInventory, "CloudFront");
  await runMultiRegion("VPC", invictusRegions, getAWSVPCInventory, "VPC");
  await runMultiRegion("Subnet", invictusRegions, getAWSSubnetInventory, "Subnet");
  await runMultiRegion("ELB", invictusRegions, getAWSELBInventory, "ELB");
  await runMultiRegion("ECS", invictusRegions, getAWSECSInventory, "ECS");
  await runMultiRegion("EKS", invictusRegions, getAWSEKSInventory, "EKS");
  await runMultiRegion("ElastiCache", invictusRegions, getAWSElastiCacheInventory, "ElastiCache");
  await runMultiRegion("API Gateway", invictusRegions, getAWSAPIGatewayInventory, "API Gateway");
  await runMultiRegion("DynamoDB", invictusRegions, getAWSDynamoDBInventory, "DynamoDB");

  const failed = results.filter((r) => !r[4]);
  console.log(`\n${results.length - failed.length}/${results.length} colectores OK`);
  if (failed.length > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
