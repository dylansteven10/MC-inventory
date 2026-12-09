/**
 * Informe diario de capacidad de Vaults — Huawei Cloud CBR
 * Correo independiente enviado a las 7 AM con el estado de uso de los vaults.
 * AWS no se configura ni se tiene en cuenta (solo Huawei Cloud).
 */

import { queryAudit } from "@/lib/db/pool";
import { getPreviousDayBogota } from "@/lib/email/compliance";
import type { DayWindow } from "@/lib/email/compliance";
import { brandHead, brandHeader, brandFooter } from "@/lib/email/brand";

// ── Types ──

export type VaultEntry = {
  accountName: string;
  accountId: string;
  region: string;
  vaultName: string;
  vaultId: string;
  usedGB: string;
  capacityGB: string;
  usedPercent: number;
  usedPercentStr: string;
};

export type VaultAccountSummary = {
  accountName: string;
  accountId: string;
  region: string;
  vaultCount: number;
  totalUsedGB: number;
  totalCapacityGB: number;
  avgUsedPercent: number;
  vaults: VaultEntry[];
};

export type VaultsInformeData = {
  generatedAt: string;
  dateLabel: string;
  day: DayWindow;
  totalVaults: number;
  totalUsedGB: number;
  totalCapacityGB: number;
  avgUsedPercent: number;
  criticalVaults: number;  // >= 90%
  warningVaults: number;   // >= 70%
  healthyVaults: number;   // < 70%
  accounts: VaultAccountSummary[];
};

// ── Helpers ──

function formatGB(bytes: number): string {
  const gb = bytes / (1024 ** 3);
  if (gb >= 1000) return `${(gb / 1024).toFixed(1)} TB`;
  return `${gb.toFixed(1)} GB`;
}

function esc(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ── Data generation ──

export async function generateVaultsInformeData(day?: DayWindow): Promise<VaultsInformeData> {
  const target = day || getPreviousDayBogota();
  const now = new Date();

  const res = await queryAudit<{
    account_name: string;
    account_id: string;
    region: string;
    vault_name: string;
    vault_id: string;
    used_bytes: string;
    capacity_bytes: string;
    used_percent: string;
  }>(
    `SELECT account_name, account_id, region, vault_name, vault_id, used_bytes, capacity_bytes, used_percent
     FROM vault_capacity
     WHERE provider = 'HUAWEI CLOUD'
     ORDER BY account_name, vault_name`,
  );

  // Group by account
  const byAccount = new Map<string, VaultEntry[]>();
  for (const r of res.rows) {
    const key = `${r.account_id}`;
    if (!byAccount.has(key)) byAccount.set(key, []);
    const usedBytes = Number(r.used_bytes || 0);
    const capacityBytes = Number(r.capacity_bytes || 0);
    const pct = Number(r.used_percent || 0);
    byAccount.get(key)!.push({
      accountName: r.account_name,
      accountId: r.account_id,
      region: r.region,
      vaultName: r.vault_name,
      vaultId: r.vault_id,
      usedGB: formatGB(usedBytes),
      capacityGB: formatGB(capacityBytes),
      usedPercent: pct,
      usedPercentStr: `${pct.toFixed(1)}%`,
    });
  }

  const accounts: VaultAccountSummary[] = [];
  let totalVaults = 0;
  let totalUsedGB = 0;
  let totalCapacityGB = 0;
  let criticalVaults = 0;
  let warningVaults = 0;
  let healthyVaults = 0;

  for (const [accountId, vaults] of byAccount) {
    const acctUsedGB = vaults.reduce((a, v) => a + v.usedPercent, 0) > 0
      ? vaults.reduce((a, v) => {
          // Parse usedGB back to number for aggregation
          const usedStr = v.usedGB;
          const match = usedStr.match(/([\d.]+)\s*(TB|GB)/);
          if (!match) return a;
          const val = parseFloat(match[1]);
          return a + (match[2] === "TB" ? val * 1024 : val);
        }, 0)
      : 0;
    const acctCapacityGB = vaults.reduce((a, v) => {
      const capStr = v.capacityGB;
      const match = capStr.match(/([\d.]+)\s*(TB|GB)/);
      if (!match) return a;
      const val = parseFloat(match[1]);
      return a + (match[2] === "TB" ? val * 1024 : val);
    }, 0);
    const avgPct = vaults.length ? Math.round(vaults.reduce((a, v) => a + v.usedPercent, 0) / vaults.length) : 0;

    accounts.push({
      accountName: vaults[0].accountName,
      accountId,
      region: vaults[0].region,
      vaultCount: vaults.length,
      totalUsedGB: Math.round(acctUsedGB * 10) / 10,
      totalCapacityGB: Math.round(acctCapacityGB * 10) / 10,
      avgUsedPercent: avgPct,
      vaults,
    });

    totalVaults += vaults.length;
    totalUsedGB += acctUsedGB;
    totalCapacityGB += acctCapacityGB;
    for (const v of vaults) {
      if (v.usedPercent >= 90) criticalVaults++;
      else if (v.usedPercent >= 70) warningVaults++;
      else healthyVaults++;
    }
  }

  // Sort accounts A-Z
  accounts.sort((a, b) => a.accountName.localeCompare(b.accountName));

  const avgUsedPercent = totalVaults
    ? Math.round(accounts.reduce((a, c) => a + c.avgUsedPercent * c.vaultCount, 0) / totalVaults)
    : 0;

  return {
    generatedAt: now.toISOString(),
    dateLabel: target.label,
    day: target,
    totalVaults,
    totalUsedGB: Math.round(totalUsedGB * 10) / 10,
    totalCapacityGB: Math.round(totalCapacityGB * 10) / 10,
    avgUsedPercent,
    criticalVaults,
    warningVaults,
    healthyVaults,
    accounts,
  };
}

// ── Email HTML ──

export function generateVaultsEmailHtml(data: VaultsInformeData): string {
  const { accounts, totalVaults, totalUsedGB, totalCapacityGB, avgUsedPercent, criticalVaults, warningVaults, healthyVaults, dateLabel } = data;

  const accountSections = accounts.map((acct) => {
    const vaultRows = acct.vaults.map((v) => {
      const pctColor = v.usedPercent >= 90 ? "#D93025" : v.usedPercent >= 70 ? "#F9AB00" : "#1E8E3E";
      const rowBg = v.usedPercent >= 90 ? "background:#FCEBEA;" : v.usedPercent >= 70 ? "background:#FEF3D6;" : "";
      return `<tr style="${rowBg}">
        <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:13px;font-weight:500;color:#12023C;">${esc(v.vaultName)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:12px;color:#6B6B8D;text-align:right;white-space:nowrap;">${v.usedGB}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:12px;color:#6B6B8D;text-align:right;white-space:nowrap;">${v.capacityGB}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #E0DDED;font-size:12px;font-weight:600;text-align:right;white-space:nowrap;color:${pctColor};">${v.usedPercentStr}</td>
      </tr>`;
    }).join("");

    const acctPctColor = acct.avgUsedPercent >= 90 ? "#D93025" : acct.avgUsedPercent >= 70 ? "#F9AB00" : "#1E8E3E";

    return `
    <div style="margin-bottom:24px;">
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:12px;">
        <tr>
          <td style="font-size:15px;font-weight:600;color:#12023C;">${esc(acct.accountName)}</td>
          <td align="right" style="font-size:12px;color:#6B6B8D;">${esc(acct.accountId)} · ${esc(acct.region)}</td>
        </tr>
      </table>
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin-bottom:16px;">
        <tr>
          <td width="25%" style="padding:10px 12px;background:#F4F2FA;border-radius:6px 0 0 6px;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Vaults</div>
            <div style="font-size:20px;font-weight:700;color:#12023C;margin-top:2px;">${acct.vaultCount}</div>
          </td>
          <td width="25%" style="padding:10px 12px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Used Capacity</div>
            <div style="font-size:20px;font-weight:700;color:#12023C;margin-top:2px;">${acct.totalUsedGB} GB</div>
          </td>
          <td width="25%" style="padding:10px 12px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Vault Capacity</div>
            <div style="font-size:20px;font-weight:700;color:#12023C;margin-top:2px;">${acct.totalCapacityGB} GB</div>
          </td>
          <td width="25%" style="padding:10px 12px;background:#F4F2FA;border-radius:0 6px 6px 0;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Used Capacity %</div>
            <div style="font-size:20px;font-weight:700;color:${acctPctColor};margin-top:2px;">${acct.avgUsedPercent}%</div>
          </td>
        </tr>
      </table>
      <table cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse;border:1px solid #E0DDED;border-radius:8px;overflow:hidden;">
        <thead>
          <tr style="background:#561EEA;">
            <th align="left" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Vault</th>
            <th align="right" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Used Capacity (GB)</th>
            <th align="right" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Vault Capacity (GB)</th>
            <th align="right" style="padding:8px 10px;font-size:11px;font-weight:600;color:#ffffff;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid #E0DDED;">Used Capacity %</th>
          </tr>
        </thead>
        <tbody>${vaultRows}</tbody>
      </table>
    </div>`;
  }).join("");

  return `<!DOCTYPE html>
<html lang="es">
<head>
${brandHead(`Informe diario de capacidad de Vaults — ${esc(dateLabel)}`)}
</head>
<body style="margin:0;padding:0;background:#F4F2FA;font-family:'Montserrat','Segoe UI',Arial,sans-serif;">
<center style="width:100%;padding:24px 0;">
<table cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:960px;width:100%;margin:0 auto;">

  ${brandHeader("Informe diario de capacidad de Vaults — Huawei Cloud", esc(dateLabel))}

  <tr>
    <td style="background:#ffffff;padding:24px 32px;border-left:1px solid #E0DDED;border-right:1px solid #E0DDED;">
      <div style="font-size:16px;font-weight:600;color:#12023C;margin-bottom:6px;">Resumen ejecutivo — Huawei Cloud CBR</div>
      ${criticalVaults > 0 ? `<div style="font-size:13px;font-weight:700;color:#ffffff;background:#D93025;border-radius:8px;padding:12px 16px;margin-bottom:16px;">⚠ ${criticalVaults} vault(s) con uso ≥ 90% — riesgo crítico</div>` : ""}
      ${warningVaults > 0 ? `<div style="font-size:13px;font-weight:600;color:#8A5A00;background:#FBF3E7;border:1px solid #F3D488;border-radius:8px;padding:12px 16px;margin-bottom:16px;">⚡ ${warningVaults} vault(s) con uso ≥ 70% — atención requerida</div>` : ""}
      ${criticalVaults === 0 && warningVaults === 0 ? `<div style="font-size:13px;font-weight:600;color:#1E8E3E;background:#E8F5EE;border:1px solid #A3D9B4;border-radius:8px;padding:12px 16px;margin-bottom:16px;">✓ Todos los vaults con uso menor al 70%</div>` : ""}
      <table cellpadding="0" cellspacing="0" border="0" width="100%">
        <tr>
          <td width="20%" style="padding:12px 14px;background:#F4F2FA;border-radius:8px 0 0 0;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Total vaults</div>
            <div style="font-size:24px;font-weight:700;color:#12023C;margin-top:4px;">${totalVaults}</div>
          </td>
          <td width="20%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#D93025;text-transform:uppercase;letter-spacing:0.5px;">Críticos (≥90%)</div>
            <div style="font-size:24px;font-weight:700;color:#D93025;margin-top:4px;">${criticalVaults}</div>
          </td>
          <td width="20%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#F9AB00;text-transform:uppercase;letter-spacing:0.5px;">Alerta (≥70%)</div>
            <div style="font-size:24px;font-weight:700;color:#F9AB00;margin-top:4px;">${warningVaults}</div>
          </td>
          <td width="20%" style="padding:12px 14px;background:#F4F2FA;border-right:1px solid #E0DDED;">
            <div style="font-size:11px;color:#1E8E3E;text-transform:uppercase;letter-spacing:0.5px;">Sanos (&lt;70%)</div>
            <div style="font-size:24px;font-weight:700;color:#1E8E3E;margin-top:4px;">${healthyVaults}</div>
          </td>
          <td width="20%" style="padding:12px 14px;background:#F4F2FA;border-radius:0 8px 0 0;">
            <div style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Used Capacity %</div>
            <div style="font-size:24px;font-weight:700;color:#12023C;margin-top:4px;">${avgUsedPercent}%</div>
          </td>
        </tr>
        <tr>
          <td colspan="5" style="padding:12px 14px;background:#F4F2FA;border-radius:0 0 8px 8px;border-top:1px solid #E0DDED;">
            <table cellpadding="0" cellspacing="0" border="0" width="100%">
              <tr>
                <td width="50%" style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Total usado</td>
                <td width="50%" style="font-size:11px;color:#6B6B8D;text-transform:uppercase;letter-spacing:0.5px;">Total capacidad</td>
              </tr>
              <tr>
                <td style="font-size:18px;font-weight:700;color:#6B6B8D;">${totalUsedGB} GB</td>
                <td style="font-size:18px;font-weight:700;color:#6B6B8D;">${totalCapacityGB} GB</td>
              </tr>
            </table>
          </td>
        </tr>
      </table>
    </td>
  </tr>

  <tr>
    <td style="background:#ffffff;padding:24px 32px;border-left:1px solid #E0DDED;border-right:1px solid #E0DDED;">
      <div style="background:#E152AE;padding:16px 20px;border-radius:10px 10px 0 0;">
        <table cellpadding="0" cellspacing="0" border="0" width="100%">
          <tr>
            <td>
              <span style="font-size:18px;font-weight:700;color:#ffffff;">Huawei Cloud CBR</span>
              <span style="font-size:13px;color:rgba(255,255,255,0.8);margin-left:12px;">${accounts.length} cuenta(s) · ${totalVaults} vaults</span>
            </td>
          </tr>
        </table>
      </div>
      <div style="padding:20px;background:#ffffff;border:1px solid #E0DDED;border-top:none;border-radius:0 0 10px 10px;">
        ${accountSections}
      </div>
    </td>
  </tr>

  ${brandFooter(esc(dateLabel))}

</table>
</center>
</body>
</html>`;
}

// ── Email plain text ──

export function generateVaultsEmailText(data: VaultsInformeData): string {
  const lines: string[] = [];
  lines.push("MC Inventory — Informe diario de capacidad de Vaults (Huawei Cloud)");
  lines.push(data.dateLabel);
  lines.push("");
  lines.push("=== RESUMEN EJECUTIVO ===");
  lines.push(`Total vaults: ${data.totalVaults}`);
  lines.push(`Críticos (≥90%): ${data.criticalVaults}`);
  lines.push(`Alerta (≥70%): ${data.warningVaults}`);
  lines.push(`Sanos (<70%): ${data.healthyVaults}`);
  lines.push(`Used Capacity %: ${data.avgUsedPercent}%`);
  lines.push(`Total usado: ${data.totalUsedGB} GB`);
  lines.push(`Total capacidad: ${data.totalCapacityGB} GB`);
  lines.push("");

  for (const acct of data.accounts) {
    lines.push(`-- ${acct.accountName} (${acct.accountId}) — ${acct.region} --`);
    lines.push(`  Vaults: ${acct.vaultCount} | Used Capacity: ${acct.totalUsedGB} GB | Vault Capacity: ${acct.totalCapacityGB} GB | Used Capacity %: ${acct.avgUsedPercent}%`);
    lines.push("");
    for (const v of acct.vaults) {
      const flag = v.usedPercent >= 90 ? "[CRÍTICO] " : v.usedPercent >= 70 ? "[ALERTA] " : "";
      lines.push(`  ${flag}${v.vaultName}: ${v.usedGB} / ${v.capacityGB} (${v.usedPercentStr})`);
    }
    lines.push("");
  }

  lines.push("—");
  lines.push("UX Technology · MC Inventory");
  lines.push("Informe generado automáticamente");

  return lines.join("\n");
}
