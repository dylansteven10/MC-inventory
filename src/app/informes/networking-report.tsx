"use client";

import { AlertTriangle, CheckCircle2, Network, Shield, ShieldCheck, XCircle } from "lucide-react";
import type { NetworkingInformeData } from "@/lib/email/informe-networking";
import { Collapsible, MetricCard, formatBytes } from "./shared";

type Props = {
  data: NetworkingInformeData;
  cuentasAbiertas: Set<string>;
  onToggleCuenta: (id: string) => void;
};

function statusBadge(status: string): string {
  if (status === "COMPLETED") return "bg-emerald-500/10 text-emerald-400 border-emerald-500/20";
  if (status === "EMPTY") return "bg-amber-500/10 text-amber-400 border-amber-500/20";
  return "bg-red-500/10 text-red-400 border-red-500/20";
}

function statusLabel(status: string): string {
  if (status === "COMPLETED") return "OK";
  if (status === "EMPTY") return "Vacío (0B)";
  return "Sin backup";
}

function deviceTypeBadge(type: string): string {
  return type === "pfsense"
    ? "bg-cyan-500/10 text-cyan-300 border-cyan-500/20"
    : "bg-orange-500/10 text-orange-300 border-orange-500/20";
}

function deviceTypeLabel(type: string): string {
  return type === "pfsense" ? "pfSense" : "FortiGate";
}

export default function NetworkingReport({ data, cuentasAbiertas, onToggleCuenta }: Props) {
  return (
    <>
      {/* Resumen global */}
      <div className="page-section" style={{ animationDelay: "0.05s" }}>
        {data.missingDevices > 0 ? (
          <div className="mb-3 rounded-2xl border border-red-500/30 bg-red-500/10 p-4 flex items-center gap-3">
            <span className="text-2xl font-black text-red-400 tabular-nums">{data.missingDevices}</span>
            <p className="text-sm font-semibold text-red-300">equipo(s) de telecomunicaciones SIN BACKUP del lunes {data.dateLabel}</p>
          </div>
        ) : (
          <div className="mb-3 rounded-2xl border border-emerald-500/20 bg-emerald-500/5 p-4">
            <p className="text-sm font-semibold text-emerald-300">✓ Todos los equipos de telecomunicaciones tienen su backup de configuración</p>
          </div>
        )}
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
          <MetricCard label="Total equipos" value={data.totalDevices} icon={<Network size={16} />} color="#06b6d4" />
          <MetricCard label="Completados" value={data.completedDevices} icon={<CheckCircle2 size={16} />} color="#10b981" />
          <MetricCard label="Sin backup" value={data.missingDevices} icon={<XCircle size={16} />} color="#ef4444" />
          <MetricCard label="FortiGate / pfSense" value={`${data.fortigateCount} / ${data.pfsenseCount}`} icon={<Shield size={16} />} color="#f59e0b" />
          <MetricCard label="Cobertura" value={`${data.coveragePct}%`} icon={<ShieldCheck size={16} />} color={data.coveragePct === 100 ? "#10b981" : data.coveragePct >= 70 ? "#f59e0b" : "#ef4444"} />
        </div>
      </div>

      {/* Detalle por cuenta */}
      <div className="page-section" style={{ animationDelay: "0.1s" }}>
        <div className="rounded-2xl border border-[var(--border)] bg-[var(--bg-card)]/60 backdrop-blur-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-[var(--border)]">
            <div className="flex items-center gap-2">
              <Network size={16} className="text-cyan-400" />
              <span className="text-sm font-semibold">Telecomunicaciones — AWS S3</span>
              <span className="ml-2 px-2 py-0.5 rounded-full text-[10px] font-bold bg-cyan-500/20 text-cyan-300">
                {data.accounts.length} cuentas · {data.totalDevices} equipos
              </span>
              <span className="ml-auto text-xs text-[var(--text-secondary)]">
                Backup del lunes: <span className="font-semibold text-[var(--text-primary)]">{data.dateLabel}</span>
              </span>
            </div>
          </div>

          <div className="p-5 space-y-4">
            {/* Tabla resumen por cuenta */}
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead className="bg-[var(--bg-hover)]/60 border-b border-[var(--border)]">
                  <tr>
                    {["Cuenta", "Bucket S3", "Equipos", "Completados", "Sin backup", "Volumen"].map((h) => (
                      <th key={h} className="px-3 py-3 text-left text-[11px] uppercase tracking-wider text-[var(--text-secondary)] whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {data.accounts.map((a) => (
                    <tr key={a.accountId} className="border-b border-[var(--border)] hover:bg-[var(--bg-hover)]/40 transition">
                      <td className="px-3 py-3 text-sm font-medium">{a.accountName}</td>
                      <td className="px-3 py-3 text-xs text-[var(--text-secondary)] font-mono">{a.bucketName}</td>
                      <td className="px-3 py-3 text-sm text-center">{a.deviceCount}</td>
                      <td className="px-3 py-3 text-sm text-center text-emerald-400 font-semibold">{a.completed}</td>
                      <td className="px-3 py-3 text-sm text-center">
                        {a.missing > 0 ? (
                          <span className="px-2 py-0.5 rounded-full text-[10px] border font-bold bg-red-500/10 text-red-400 border-red-500/20">{a.missing}</span>
                        ) : (
                          <span className="text-[var(--text-secondary)]">0</span>
                        )}
                      </td>
                      <td className="px-3 py-3 text-xs whitespace-nowrap tabular-nums">{formatBytes(a.totalBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Detalle por cuenta */}
            {data.accounts.map((a) => {
              const abierta = cuentasAbiertas.has(a.accountId);
              return (
                <Collapsible
                  key={a.accountId}
                  open={abierta}
                  onToggle={() => onToggleCuenta(a.accountId)}
                  title={<span className="truncate">{a.accountName} <span className="text-xs font-normal text-[var(--text-secondary)]">({a.bucketName})</span></span>}
                  hint={`${a.deviceCount} equipos · ${a.completed} completados`}
                >
                  <div className="overflow-x-auto rounded-xl border border-[var(--border)]">
                    <table className="w-full">
                      <thead className="bg-[var(--bg-hover)]/60 border-b border-[var(--border)]">
                        <tr>
                          {["Equipo", "Tipo", "Archivo de configuración", "Estado", "Tamaño"].map((h) => (
                            <th key={h} className="px-3 py-2.5 text-left text-[10px] uppercase tracking-wider text-[var(--text-secondary)] whitespace-nowrap">{h}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {a.devices.map((d) => (
                          <tr key={`${d.deviceType}-${d.deviceName}`} className={`border-b border-[var(--border)]/50 hover:bg-[var(--bg-hover)]/30 transition ${d.status !== "COMPLETED" ? "bg-red-500/[0.07]" : ""}`}>
                            <td className="px-3 py-2.5">
                              <p className="text-xs font-medium truncate max-w-[220px]">{d.deviceName}</p>
                            </td>
                            <td className="px-3 py-2.5">
                              <span className={`px-2 py-0.5 rounded-full text-[10px] border font-bold ${deviceTypeBadge(d.deviceType)}`}>
                                {deviceTypeLabel(d.deviceType)}
                              </span>
                            </td>
                            <td className="px-3 py-2.5">
                              <p className="text-[11px] text-[var(--text-secondary)] font-mono truncate max-w-[280px]">{d.fileName || "—"}</p>
                            </td>
                            <td className="px-3 py-2.5">
                              <span className={`px-2 py-0.5 rounded-full text-[10px] border font-bold ${statusBadge(d.status)}`}>
                                {d.status === "COMPLETED" ? <CheckCircle2 size={11} className="inline mr-1 -mt-0.5" /> : d.status !== "EMPTY" ? <XCircle size={11} className="inline mr-1 -mt-0.5" /> : <AlertTriangle size={11} className="inline mr-1 -mt-0.5" />}
                                {statusLabel(d.status)}
                              </span>
                            </td>
                            <td className="px-3 py-2.5 text-xs whitespace-nowrap tabular-nums">{formatBytes(d.sizeBytes)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </Collapsible>
              );
            })}
          </div>
        </div>
      </div>
    </>
  );
}
