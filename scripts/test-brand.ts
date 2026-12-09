/**
 * Prueba de marca: genera los 5 informes HTML y verifica que contengan
 * los elementos del manual de marca UX Technology (logo, gradiente,
 * Montserrat, paleta). Guarda los HTML en /tmp/opencode para inspección.
 */
import "dotenv/config";

async function main() {
  process.env.DATABASE_URL =
    process.env.DATABASE_URL_OVERRIDE ||
    "postgresql://mc_inventory:" + (process.env.POSTGRES_PASSWORD || "") + "@172.17.0.2:5432/mc_inventory";
  process.env.DATABASE_SSL = "disable";

  const fs = await import("node:fs");

  const { generateInformeData, generateEmailHtml } = await import("@/lib/email/informe");
  const { generateRdsInformeData, generateRdsEmailHtml } = await import("@/lib/email/informe-rds");
  const { generateLogsInformeData, generateLogsEmailHtml } = await import("@/lib/email/informe-logs");
  const { generateVaultsInformeData, generateVaultsEmailHtml } = await import("@/lib/email/informe-vaults");
  const { generateDatabasesInformeData, generateDatabasesEmailHtml } = await import("@/lib/email/informe-databases");

  const LOGO = "https://sos.ux.technology/pics/logos/logo-GLPI-250-white.png";
  const BRAND_MARKERS = [
    ["logo oficial", LOGO],
    ["gradiente header", "linear-gradient(135deg,#561EEA 0%,#E152AE 100%)"],
    ["Montserrat", "Montserrat"],
    ["fondo claro marca", "#F4F2FA"],
    ["borde marca", "#E0DDED"],
    ["th morado", "background:#561EEA"],
    ["navy footer", "#12023C"],
  ] as const;

  const checks: Array<{ name: string; html: string }> = [];

  const servers = await generateInformeData();
  checks.push({ name: "servers", html: generateEmailHtml(servers) });

  const rds = await generateRdsInformeData();
  checks.push({ name: "rds", html: generateRdsEmailHtml(rds) });

  const logs = await generateLogsInformeData();
  checks.push({ name: "logs", html: generateLogsEmailHtml(logs) });

  const vaults = await generateVaultsInformeData();
  checks.push({ name: "vaults", html: generateVaultsEmailHtml(vaults) });

  const dbs = await generateDatabasesInformeData();
  checks.push({ name: "databases", html: generateDatabasesEmailHtml(dbs) });

  let allOk = true;
  for (const { name, html } of checks) {
    const missing = BRAND_MARKERS.filter(([, marker]) => !html.includes(marker));
    const oldColors = ["#0f172a", "#1e293b", "#e5e7eb", "#1f2937", "#f9fafb", "#10b981", "#ef4444", "#f59e0b", "i0.wp.com"].filter((c) => html.includes(c));
    fs.writeFileSync(`/tmp/opencode/informe-${name}.html`, html);
    if (missing.length === 0 && oldColors.length === 0) {
      console.log(`✓ ${name}: marca completa (${Math.round(html.length / 1024)} KB) → /tmp/opencode/informe-${name}.html`);
    } else {
      allOk = false;
      console.log(`✗ ${name}: faltan ${missing.map(([n]) => n).join(", ") || "—"}; colores viejos: ${oldColors.join(", ") || "—"}`);
    }
  }
  console.log(allOk ? "\nTODOS LOS INFORMES CUMPLEN LA MARCA" : "\nHAY INFORMES SIN MARCA COMPLETA");
  process.exit(allOk ? 0 : 1);
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });
