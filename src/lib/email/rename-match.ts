/**
 * Detección de servidores renombrados para el informe de logs transaccionales.
 *
 * Cuando un servidor se renombra (p.ej. ec2-autorizador-cauca-grupo →
 * ec2-acertemos-autorizador-1) la carpeta YYYYMMDD del bucket pasa a usar el
 * nombre nuevo, pero el roster histórico conserva el viejo: el informe lo
 * reportaba como SIN BACKUP aunque el respaldo sí existiera. Aquí se resuelve
 * el match nombre-viejo → carpeta-nueva:
 *
 *  1. Match exacto por nombre (fuera de este módulo).
 *  2. Alias persistido en log_server_renames (fuera de este módulo).
 *  3. Fuzzy (este módulo): tokens distintivos compartidos (p.ej.
 *     "autorizador") ponderados por rareza + señal temporal (la carpeta
 *     nueva apareció alrededor de cuando desapareció la vieja) + el nombre
 *     viejo ya no existe en el inventario. Asignación 1-a-1.
 */

/** Tokens sin poder distintivo para comparar nombres de servidores. */
const GENERIC_TOKENS = new Set([
  "ec2",
  "ecs",
  "obs",
  "vm",
  "srv",
  "server",
  "servers",
  "instance",
  "local",
  "ux",
  "prod",
  "www",
  "web",
  "cloud",
  "aws",
  "backup",
  "backups",
  "log",
  "logs",
]);

/** Tokens distintivos del nombre: minúsculas, sin genéricos ni cortos. */
export function tokenizeServerName(name: string): string[] {
  return String(name || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !GENERIC_TOKENS.has(t));
}

export type RenameTarget = {
  /** Nombre viejo esperado por el roster. */
  name: string;
  /** YYYYMMDD de la última carpeta histórica del nombre viejo (null si no hay historia). */
  lastSeen: string | null;
};

export type RenameCandidate = {
  /** Nombre de la carpeta del día (nombre nuevo). */
  name: string;
  /** YYYYMMDD de la primera carpeta histórica del nombre nuevo (null si no hay historia). */
  firstSeen: string | null;
};

/** Ventana temporal del renombre: la carpeta nueva apareció alrededor de la desaparición de la vieja. */
const BACK_WINDOW_DAYS = 14;
const FORWARD_WINDOW_DAYS = 7;

function ymdPlus(ymd: string, days: number): string {
  const y = Number(ymd.slice(0, 4));
  const m = Number(ymd.slice(4, 6));
  const d = Number(ymd.slice(6, 8));
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}${String(dt.getUTCMonth() + 1).padStart(2, "0")}${String(dt.getUTCDate()).padStart(2, "0")}`;
}

/** ¿La carpeta nueva apareció alrededor de cuando desapareció la vieja? */
export function temporalRenameWindow(oldLastSeen: string | null, candidateFirstSeen: string | null): boolean {
  if (!oldLastSeen || !candidateFirstSeen) return true; // Sin historia no se bloquea.
  return (
    candidateFirstSeen >= ymdPlus(oldLastSeen, -BACK_WINDOW_DAYS) &&
    candidateFirstSeen <= ymdPlus(oldLastSeen, FORWARD_WINDOW_DAYS)
  );
}

/**
 * Score del par viejo→nuevo: suma de 1/frecuencia de cada token compartido.
 * Los tokens raros (p.ej. "autorizador" presente en 2 carpetas) pesan más
 * que los comunes (p.ej. "cauca" presente en 7 carpetas de la cuenta).
 */
export function scoreRenameMatch(
  oldTokens: string[],
  candidateTokens: string[],
  tokenFrequency: Map<string, number>,
): number {
  let score = 0;
  const shared = new Set<string>();
  for (const t of oldTokens) {
    if (shared.has(t)) continue;
    if (candidateTokens.includes(t)) {
      shared.add(t);
      score += 1 / Math.max(1, tokenFrequency.get(t) || 1);
    }
  }
  return score;
}

/**
 * Mínimo para aceptar el renombre: al menos un token compartido presente
 * en ≤ 3 carpetas de la cuenta ese día (score ≥ 1/3).
 */
export const MIN_RENAME_SCORE = 1 / 3;

/**
 * Asignación 1-a-1: cada nombre viejo recibe como máximo una carpeta nueva
 * y cada carpeta nueva se asigna a un solo nombre viejo, priorizando los
 * pares con mayor score. Devuelve Map<nombreViejo, nombreNuevo>.
 */
export function resolveRenames(
  targets: RenameTarget[],
  candidates: RenameCandidate[],
): Map<string, string> {
  const candidateTokens = new Map<string, string[]>();
  const tokenFrequency = new Map<string, number>();
  for (const c of candidates) {
    const tokens = tokenizeServerName(c.name);
    candidateTokens.set(c.name, tokens);
    for (const t of new Set(tokens)) {
      tokenFrequency.set(t, (tokenFrequency.get(t) || 0) + 1);
    }
  }

  const pairs: Array<{ target: RenameTarget; candidate: RenameCandidate; score: number }> = [];
  for (const target of targets) {
    const oldTokens = tokenizeServerName(target.name);
    if (!oldTokens.length) continue;
    for (const candidate of candidates) {
      if (!temporalRenameWindow(target.lastSeen, candidate.firstSeen)) continue;
      const score = scoreRenameMatch(oldTokens, candidateTokens.get(candidate.name) || [], tokenFrequency);
      if (score >= MIN_RENAME_SCORE) {
        pairs.push({ target, candidate, score });
      }
    }
  }

  // Mejores pares primero; determinístico por score y nombres.
  pairs.sort(
    (a, b) =>
      b.score - a.score ||
      a.target.name.localeCompare(b.target.name) ||
      a.candidate.name.localeCompare(b.candidate.name),
  );

  const result = new Map<string, string>();
  const claimed = new Set<string>();
  for (const pair of pairs) {
    if (result.has(pair.target.name) || claimed.has(pair.candidate.name)) continue;
    result.set(pair.target.name, pair.candidate.name);
    claimed.add(pair.candidate.name);
  }
  return result;
}
