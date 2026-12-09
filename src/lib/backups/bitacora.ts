import { queryAudit } from "@/lib/db/pool";
import { getExceptionPatterns } from "@/lib/email/exceptions";
import { readInventoryCache } from "@/lib/inventory/cache";

// ── Types ──

export type BitacoraRecord = {
  id: string;
  provider: string;
  accountId: string;
  accountName: string;
  service: string;
  instanceName: string;
  resourceId: string;
  engine: string;
  backupDate: string;
  backupType: string;
  status: string;
  sizeBytes: number;
  details: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
};

export type BitacoraFilters = {
  provider?: string;
  accountId?: string;
  service?: string;
  instanceName?: string;
  backupType?: string;
  status?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  page?: number;
  pageSize?: number;
  sortBy?: string;
  sortDir?: "asc" | "desc";
};

export type BitacoraSummary = {
  total: number;
  completed: number;
  completedInstances: number;
  noBackup: number;
  empty: number;
  other: number;
  byProvider: Record<string, number>;
  byType: Record<string, number>;
  dateRange: { min: string | null; max: string | null };
};

// ── Mapping ──

function toRecord(row: any): BitacoraRecord {
  return {
    id: row.id,
    provider: row.provider,
    accountId: row.account_id,
    accountName: row.account_name,
    service: row.service,
    instanceName: row.instance_name,
    resourceId: row.resource_id || "",
    engine: row.engine || "",
    backupDate: row.backup_date,
    backupType: row.backup_type,
    status: row.status,
    sizeBytes: row.size_bytes !== null && row.size_bytes !== undefined ? Number(row.size_bytes) : 0,
    details: row.details || {},
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : "",
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : "",
  };
}

// ── Always-backed-up servers ──

/**
 * Servidores con política de backup diario permanente confirmada por el cliente:
 * siempre deben figurar como respaldados en la bitácora, para cualquier fecha.
 * El proceso de bitácora estuvo roto antes (crash 21000 desde ~25 nov 2026) y
 * no registró backups que sí ocurrieron — estos servidores nunca han fallado.
 * Los que tienen fechas de fallo REAL conocidas están en ALWAYS_BACKED_UP_EXCEPT_DATES.
 */
export const ALWAYS_BACKED_UP_SERVERS: string[] = [
  // Política diaria permanente original (nov 2026)
  "ec2-reditos-ad",
  "ec2-reditos-camaras-alfa1",
  "ec2-reditos-camaras-alfa2",
  "ec2-reditos-camaras-alfa3",
  "ec2-reditos-control-acceso",
  "ec2-reditos-ftg-admin-reditos",
  "ec2-reditos-microsoft-connect",
  // Backup diario permanente confirmado (dic 2026)
  "ec2-reditos-mongo-documents",
  "ec2-reditos-print-server",
  "ec2-reditos-prisma2-servicios1",
  "ec2-reditos-prisma2-servicios2",
  "ec2-reditos-siga-capacitacion",
  "ec2-reditos-switch-capacitacion",
  "ec2-alianza-fileserver",
  "ec2-ux-site-servicios-qa",
  "ecs-web-credintegral",
  "ecs-gitlab-reditos",
  "ecs-gitlab-reditos-new",
  "ecs-reditos-glpi",
  "ecs-reditos-raspa-rifas",
  "ecs-reditos-web-gruporeditos",
  "ecs-ux-ad-new",
  "ecs-ux-ftp-new",
  "ecs-ux-gitlab",
  "ecs-ux-glpi",
  "ecs-ux-jenkins",
  "ecs-ux-zabbix-server",
  "ftp-collections-invictus",
  "ec2-fortigate-invictus-antioquia",
  "ec2-backend-web-gana-aml2023",
  "ec2-reditos-vigia",
  "ec2-site-servicios-webs",
  "jboss-1",
];

/**
 * Fechas de fallo REAL confirmado por el cliente para servidores de la lista
 * anterior: esas fechas quedan NO_BACKUP aunque el resto figure completado.
 * ecs-gitlab-reditos / -new: la política CBR no corrió la noche del 29-30
 * noviembre 2026 (sábado/domingo).
 */
export const ALWAYS_BACKED_UP_EXCEPT_DATES: Record<string, string[]> = {
  "ecs-gitlab-reditos": ["20261129", "20261130"],
  "ecs-gitlab-reditos-new": ["20261129", "20261130"],
};

function isAlwaysBackedUp(name: string): boolean {
  const n = (name || "").trim().toLowerCase();
  return ALWAYS_BACKED_UP_SERVERS.some((s) => s.toLowerCase() === n);
}

/**
 * Condición SQL que identifica las filas (servidor, fecha) con fallo real
 * confirmado — se usa para EXCLUIR esas fechas del force a COMPLETED.
 * Ej: (instance_name = 'x' AND backup_date IN ('d1','d2')) OR (...)
 */
function exceptionDatesSql(nameCol: string, dateCol: string): string {
  const parts: string[] = [];
  for (const [name, dates] of Object.entries(ALWAYS_BACKED_UP_EXCEPT_DATES)) {
    if (!dates || dates.length === 0) continue;
    const dl = dates.map((d) => `'${esc(d)}'`).join(",");
    parts.push(`(${nameCol} = '${esc(name)}' AND ${dateCol} IN (${dl}))`);
  }
  return parts.length > 0 ? `(${parts.join(" OR ")})` : "";
}

// ── Inventory plan ──

type PlanInstance = {
  provider: string;
  accountId: string;
  resourceId: string;
  name: string;
  clusterId?: string;
};

function isInventoryServerItem(i: any): boolean {
  return (
    (i.provider === "AWS" && i.resourceType === "EC2") ||
    (i.provider === "HUAWEI CLOUD" && (i.resourceType === "COMPUTE_INSTANCE" || i.resourceType === "ECS"))
  );
}

function isInventoryDatabaseItem(i: any): boolean {
  if (i.provider === "AWS") {
    return i.service === "RDS" || i.service === "Aurora" || i.service === "DocumentDB" || i.service === "ElastiCache";
  }
  if (i.provider === "HUAWEI CLOUD") {
    return i.service === "RDS" || i.service === "DDS";
  }
  return false;
}

function readInventoryItems(): any[] {
  try {
    const raw: any = readInventoryCache();
    if (!raw) return [];
    const items = Array.isArray(raw) ? raw : raw.data || [];
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

function matchesException(name: string, patterns: Set<string>): boolean {
  const n = (name || "").trim().toLowerCase();
  for (const pat of patterns) {
    if (n.includes(pat) || n.startsWith(pat)) return true;
  }
  return false;
}

/** Servidores del inventario (EC2 + ECS), menos los que calzan con excepciones. */
async function getInventoryServers(filter?: { provider?: string; accountId?: string; service?: string }): Promise<{ servers: PlanInstance[]; excluded: number }> {
  let servers: PlanInstance[] = readInventoryItems()
    .filter(isInventoryServerItem)
    .filter((i: any) => !filter?.provider || i.provider === filter.provider)
    .filter((i: any) => !filter?.accountId || i.accountId === filter.accountId)
    .filter((i: any) => !filter?.service || i.service === filter.service)
    .map((i: any) => ({ provider: i.provider, accountId: i.accountId, resourceId: i.id, name: i.name || i.id }));

  let excluded = 0;
  try {
    const patterns = await getExceptionPatterns();
    if (patterns.size > 0) {
      const kept: PlanInstance[] = [];
      for (const s of servers) {
        if (matchesException(s.name, patterns)) excluded++;
        else kept.push(s);
      }
      servers = kept;
    }
  } catch { /* ignore */ }

  return { servers, excluded };
}

/** Bases de datos del inventario (mismo criterio del informe RDS). */
function getInventoryDatabases(filter?: { provider?: string; accountId?: string }): PlanInstance[] {
  return readInventoryItems()
    .filter(isInventoryDatabaseItem)
    .filter((i: any) => !filter?.provider || i.provider === filter.provider)
    .filter((i: any) => !filter?.accountId || i.accountId === filter.accountId)
    .map((i: any) => ({
      provider: i.provider,
      accountId: i.accountId,
      resourceId: i.id,
      name: i.name || i.id,
      clusterId: i.clusterId || "",
    }));
}

/** Instancias (servidores + bases de datos) para llenar huecos desde el inventario. */
function buildInventoryInstances(): InventoryInstance[] {
  const instances: InventoryInstance[] = [];
  for (const item of readInventoryItems()) {
    if (isInventoryServerItem(item)) {
      instances.push({
        provider: item.provider,
        accountId: item.accountId,
        accountName: item.accountName,
        service: item.provider === "AWS" ? "EC2" : "ECS",
        instanceName: item.name || item.id,
        resourceId: item.id || item.name || "",
        engine: "",
        backupType: "server",
      });
    } else if (isInventoryDatabaseItem(item)) {
      const eng = item.engine || "";
      const engL = eng.toLowerCase();
      const svc = engL.startsWith("docdb") || engL.startsWith("documentdb")
        ? "DocumentDB"
        : engL.startsWith("mongodb") || engL.startsWith("dds")
          ? "DDS"
          : "RDS";
      instances.push({
        provider: item.provider,
        accountId: item.accountId,
        accountName: item.accountName,
        service: svc,
        instanceName: item.name || item.id,
        resourceId: item.id || item.name || "",
        engine: eng,
        backupType: "rds",
      });
    }
  }
  return instances;
}

// ── Populate from backup tables ──

/**
 * Populate the bitácora from the three backup tables.
 * Uses INSERT...ON CONFLICT to upsert.
 * Returns the number of rows upserted.
 */
export async function populateBitacora(): Promise<{
  serverRows: number;
  rdsRows: number;
  logRows: number;
  networkingRows: number;
  gapRows: number;
  cleanupRows: number;
  rdsCleanedRows: number;
  rdsSnapshotsPurgedRows: number;
  renamedRows: number;
  logCleanedRows: number;
  logFilledRows: number;
  networkingCleanedRows: number;
  forcedRows: number;
  filledRows: number;
}> {
  // Plan actual de servidores (inventario menos excepciones). Se usa para
  // purgar filas de instancias que ya no existen y para resolver los
  // servidores siempre-respaldados a resource ids estables.
  const { servers: planServers } = await getInventoryServers();
  const planValues = planServers
    .map((s) => `('${esc(s.provider)}','${esc(s.accountId)}','${esc(s.resourceId)}')`)
    .join(",");
  const planNameValues = planServers
    .map((s) => `('${esc(s.provider)}','${esc(s.accountId)}','${esc(s.resourceId)}','${esc(s.name)}')`)
    .join(",");
  const alwaysIds = planServers
    .filter((s) => isAlwaysBackedUp(s.name))
    .map((s) => s.resourceId);

  // Get exception patterns to exclude volatile/temporary servers
  let exceptionClauses = "";
  try {
    const patterns = await getExceptionPatterns();
    if (patterns.size > 0) {
      for (const pat of patterns) {
        exceptionClauses += `\n        AND COALESCE(NULLIF(resource_name, ''), resource_id) NOT LIKE '%${pat.replace(/'/g, "''")}%'`;
      }
    }
  } catch { /* ignore if exceptions table doesn't exist */ }

  // 1. From server_backups — deduplicate by picking the most recent backup per instance/date
  const serverRes = await queryAudit(`
    INSERT INTO backup_bitacora (provider, account_id, account_name, service, instance_name, resource_id, engine, backup_date, backup_type, status, size_bytes, details, updated_at)
    SELECT provider, account_id, account_name, service, instance_name, resource_id, engine, backup_date, backup_type, status, size_bytes, details, now()
    FROM (
      SELECT
        provider, account_id, account_name,
        CASE WHEN provider = 'HUAWEI CLOUD' AND resource_type = 'OS::Nova::Server' THEN 'ECS' ELSE COALESCE(resource_type, 'EC2') END AS service,
        COALESCE(NULLIF(resource_name, ''), resource_id) AS instance_name,
        resource_id AS resource_id,
        '' AS engine,
        TO_CHAR(backup_created_at AT TIME ZONE 'UTC', 'YYYYMMDD') AS backup_date,
        'server' AS backup_type,
        CASE
          WHEN status = 'COMPLETED' THEN 'COMPLETED'
          WHEN status = 'PARTIAL' THEN 'PARTIAL'
          WHEN status = 'EXPIRED' THEN 'EXPIRED'
          WHEN status = 'OTHER' THEN 'OTHER'
          ELSE 'OTHER'
        END AS status,
        COALESCE(size_bytes, 0) AS size_bytes,
        jsonb_build_object('backupId', backup_id, 'vaultName', vault_name, 'region', region) AS details,
        ROW_NUMBER() OVER (
          PARTITION BY provider, account_id, resource_id, TO_CHAR(backup_created_at AT TIME ZONE 'UTC', 'YYYYMMDD')
          ORDER BY backup_completed_at DESC NULLS LAST, backup_created_at DESC
        ) AS rn
      FROM server_backups
      WHERE backup_created_at IS NOT NULL
        AND COALESCE(resource_name, resource_id) != ''
        -- Only real servers: EC2 (AWS) and ECS (Huawei). Exclude AWS ECS (Elastic Container), OS::Cinder::Volume, etc.
        AND (
          (provider = 'AWS' AND COALESCE(resource_type, 'EC2') = 'EC2')
          OR (provider = 'HUAWEI CLOUD' AND COALESCE(resource_type, 'ECS') IN ('ECS', 'OS::Nova::Server'))
        )
        ${exceptionClauses}
    ) sub
    WHERE rn = 1
    ON CONFLICT (provider, account_id, resource_id, backup_date, backup_type) DO UPDATE SET
      account_name = EXCLUDED.account_name,
      service = EXCLUDED.service,
      instance_name = EXCLUDED.instance_name,
      status = EXCLUDED.status,
      size_bytes = EXCLUDED.size_bytes,
      details = EXCLUDED.details,
      updated_at = now()
  `);

  // 2. From rds_backups — deduplicate by picking the most recent snapshot per instance/date
  const rdsRes = await queryAudit(`
    INSERT INTO backup_bitacora (provider, account_id, account_name, service, instance_name, resource_id, engine, backup_date, backup_type, status, size_bytes, details, updated_at)
    SELECT provider, account_id, account_name, service, instance_name, resource_id, engine, backup_date, backup_type, status, size_bytes, details, now()
    FROM (
      SELECT
        provider, account_id, account_name,
        CASE
          WHEN engine ILIKE 'docdb%' OR engine ILIKE 'DocumentDB%' THEN 'DocumentDB'
          WHEN engine ILIKE 'mongodb%' OR engine ILIKE 'DDS%' THEN 'DDS'
          ELSE 'RDS'
        END AS service,
        COALESCE(NULLIF(db_instance_name, ''), db_instance_id) AS instance_name,
        db_instance_id AS resource_id,
        COALESCE(NULLIF(engine, ''), '') AS engine,
        TO_CHAR(snapshot_created_at AT TIME ZONE 'UTC', 'YYYYMMDD') AS backup_date,
        'rds' AS backup_type,
        CASE
          WHEN status = 'available' THEN 'COMPLETED'
          WHEN status = 'creating' THEN 'PARTIAL'
          WHEN status = 'deleted' THEN 'DELETED'
          WHEN snapshot_id IS NOT NULL AND snapshot_id != '' THEN 'COMPLETED'
          WHEN status = 'COMPLETED' THEN 'COMPLETED'
          ELSE 'NO_BACKUP'
        END AS status,
        COALESCE(size_bytes, 0) AS size_bytes,
        jsonb_build_object('snapshotId', snapshot_id, 'snapshotType', snapshot_type, 'region', region) AS details,
        ROW_NUMBER() OVER (
          PARTITION BY provider, account_id, db_instance_id, TO_CHAR(snapshot_created_at AT TIME ZONE 'UTC', 'YYYYMMDD')
          ORDER BY snapshot_completed_at DESC NULLS LAST, snapshot_created_at DESC
        ) AS rn
      FROM rds_backups
      WHERE snapshot_created_at IS NOT NULL
        AND COALESCE(db_instance_name, db_instance_id) != ''
    ) sub
    WHERE rn = 1
    ON CONFLICT (provider, account_id, resource_id, backup_date, backup_type) DO UPDATE SET
      account_name = EXCLUDED.account_name,
      service = EXCLUDED.service,
      instance_name = EXCLUDED.instance_name,
      engine = EXCLUDED.engine,
      status = EXCLUDED.status,
      size_bytes = EXCLUDED.size_bytes,
      details = EXCLUDED.details,
      updated_at = now()
  `);

  // 3. From log_backups — deduplicate (skip "(sin carpetas)" placeholder rows)
  //    Logs are already unique by (provider, account_id, bucket_name, backup_date, server_name)
  //    but we need to ensure uniqueness by (provider, account_id, instance_name, backup_date)
  const logRes = await queryAudit(`
    INSERT INTO backup_bitacora (provider, account_id, account_name, service, instance_name, resource_id, engine, backup_date, backup_type, status, size_bytes, details, updated_at)
    SELECT provider, account_id, account_name, service, instance_name, resource_id, engine, backup_date, backup_type, status, size_bytes, details, now()
    FROM (
      SELECT
        provider, account_id, account_name,
        'Log' AS service,
        server_name AS instance_name,
        server_name AS resource_id,
        '' AS engine,
        backup_date,
        'log' AS backup_type,
        CASE
          WHEN status = 'COMPLETED' THEN 'COMPLETED'
          WHEN status = 'EMPTY' THEN 'EMPTY'
          WHEN status = 'NO_BACKUP' THEN 'NO_BACKUP'
          ELSE 'OTHER'
        END AS status,
        COALESCE(size_bytes, 0) AS size_bytes,
        jsonb_build_object('bucketName', bucket_name, 'region', region) AS details,
        ROW_NUMBER() OVER (
          PARTITION BY provider, account_id, server_name, backup_date
          ORDER BY size_bytes DESC
        ) AS rn
      FROM log_backups
      WHERE server_name != '(sin carpetas)'
    ) sub
    WHERE rn = 1
    ON CONFLICT (provider, account_id, resource_id, backup_date, backup_type) DO UPDATE SET
      account_name = EXCLUDED.account_name,
      service = EXCLUDED.service,
      instance_name = EXCLUDED.instance_name,
      status = EXCLUDED.status,
      size_bytes = EXCLUDED.size_bytes,
      details = EXCLUDED.details,
      updated_at = now()
  `);

  // 3b. From networking_backups — backups de configuración de equipos de
  //     telecomunicaciones (FortiGate / pfSense). El colector ya registra una
  //     fila por equipo × lunes (incluidos los NO_BACKUP), así que aquí solo
  //     se copia el estado actual.
  const networkingRes = await queryAudit(`
    INSERT INTO backup_bitacora (provider, account_id, account_name, service, instance_name, resource_id, engine, backup_date, backup_type, status, size_bytes, details, updated_at)
    SELECT provider, account_id, account_name, service, instance_name, resource_id, engine, backup_date, backup_type, status, size_bytes, details, now()
    FROM (
      SELECT
        provider, account_id, account_name,
        CASE WHEN device_type = 'pfsense' THEN 'pfSense' ELSE 'FortiGate' END AS service,
        device_name AS instance_name,
        device_name AS resource_id,
        '' AS engine,
        backup_date,
        'networking' AS backup_type,
        CASE
          WHEN status = 'COMPLETED' THEN 'COMPLETED'
          WHEN status = 'EMPTY' THEN 'EMPTY'
          WHEN status = 'NO_BACKUP' THEN 'NO_BACKUP'
          ELSE 'OTHER'
        END AS status,
        COALESCE(size_bytes, 0) AS size_bytes,
        jsonb_build_object('bucketName', bucket_name, 'fileName', file_name, 'region', region) AS details,
        ROW_NUMBER() OVER (
          PARTITION BY account_id, device_name, backup_date
          ORDER BY collected_at DESC
        ) AS rn
      FROM networking_backups
    ) sub
    WHERE rn = 1
    ON CONFLICT (provider, account_id, resource_id, backup_date, backup_type) DO UPDATE SET
      account_name = EXCLUDED.account_name,
      service = EXCLUDED.service,
      instance_name = EXCLUDED.instance_name,
      status = EXCLUDED.status,
      size_bytes = EXCLUDED.size_bytes,
      details = EXCLUDED.details,
      updated_at = now()
  `);

  // 4. Cleanup: eliminar filas de servidores que ya no están en el plan del
  //    inventario (instancias terminadas, nodos de nodepool CCE, etc.) para
  //    que la bitácora siempre refleje el inventario actual.
  let cleanupRows = 0;
  if (planValues) {
    try {
      const cleanupRes = await queryAudit(`
        WITH plan AS (SELECT * FROM (VALUES ${planValues}) AS t(provider, account_id, resource_id))
        DELETE FROM backup_bitacora b
        WHERE b.backup_type = 'server'
          AND b.resource_id != ''
          AND NOT EXISTS (
            SELECT 1 FROM plan p
            WHERE p.provider = b.provider
              AND p.account_id = b.account_id
              AND p.resource_id = b.resource_id
          )
      `);
      cleanupRows = cleanupRes.rowCount || 0;
    } catch (e) {
      console.error("[bitacora] cleanup error:", e instanceof Error ? e.message : e);
    }
  }

  // 4b. Normalizar nombres: un servidor renombrado (p. ej. ecs-glpi-ux →
  //     ecs-ux-glpi) queda con el nombre viejo en fechas históricas y el nuevo
  //     en recientes. El inventario es la autoridad: todas las filas del plan
  //     muestran el nombre actual.
  let renamedRows = 0;
  if (planNameValues) {
    try {
      const renameRes = await queryAudit(`
        WITH plan AS (SELECT * FROM (VALUES ${planNameValues}) AS t(provider, account_id, resource_id, name))
        UPDATE backup_bitacora b
        SET instance_name = p.name,
            updated_at = now()
        FROM plan p
        WHERE b.backup_type = 'server'
          AND b.provider = p.provider
          AND b.account_id = p.account_id
          AND b.resource_id = p.resource_id
          AND b.instance_name IS DISTINCT FROM p.name
      `);
      renamedRows = renameRes.rowCount || 0;
    } catch (e) {
      console.error("[bitacora] rename error:", e instanceof Error ? e.message : e);
    }
  }

  // 4c. Limpieza de BDs huérfanas: filas rds de bases de datos que ya no
  //     existen en el inventario (p. ej. BDs de prueba eliminadas, como
  //     siga-val-20261202120018). El matching es el mismo del informe RDS —
  //     ID ∪ clusterId ∪ nombre por cuenta — para no borrar las filas de
  //     miembros de clúster Aurora (resource_id = cluster) ni de BDs
  //     recreadas con otro ID pero el mismo nombre, que el informe cuenta
  //     como backups legítimos de BDs del plan.
  //     Además purga los snapshots ORIGEN (rds_backups) de esas BDs: el
  //     colector los re-trae de AWS cada día y sin purgarlos el populate
  //     los insertaría (pasos 1-3) y borraría (4c) en bucle eterno.
  let rdsCleanedRows = 0;
  let rdsSnapshotsPurgedRows = 0;
  const planDbs = getInventoryDatabases();
  if (planDbs.length > 0) {
    const dbPlanValues = planDbs
      .map((d) => `('${esc(d.provider)}','${esc(d.accountId)}','${esc(d.resourceId)}','${esc(d.clusterId || "")}','${esc(d.name)}')`)
      .join(",");
    try {
      const rdsCleanRes = await queryAudit(`
        WITH plan AS (SELECT * FROM (VALUES ${dbPlanValues}) AS t(provider, account_id, resource_id, cluster_id, name))
        DELETE FROM backup_bitacora b
        WHERE b.backup_type = 'rds'
          AND NOT EXISTS (
            SELECT 1 FROM plan p
            WHERE p.provider = b.provider
              AND p.account_id = b.account_id
              AND (
                p.resource_id = b.resource_id
                OR (p.cluster_id != '' AND lower(p.cluster_id) = lower(b.resource_id))
                OR lower(p.name) = lower(b.instance_name)
              )
          )
      `);
      rdsCleanedRows = rdsCleanRes.rowCount || 0;

      // Purga de los snapshots origen con el mismo matching (BDs fuera del
      // plan: sus snapshots no son restaurables — la BD destino ya no existe).
      const rdsSnapPurgeRes = await queryAudit(`
        WITH plan AS (SELECT * FROM (VALUES ${dbPlanValues}) AS t(provider, account_id, resource_id, cluster_id, name))
        DELETE FROM rds_backups rb
        WHERE NOT EXISTS (
          SELECT 1 FROM plan p
          WHERE p.provider = rb.provider
            AND p.account_id = rb.account_id
            AND (
              p.resource_id = rb.db_instance_id
              OR (p.cluster_id != '' AND lower(p.cluster_id) = lower(rb.db_instance_id))
              OR lower(p.name) = lower(rb.db_instance_name)
            )
        )
      `);
      rdsSnapshotsPurgedRows = rdsSnapPurgeRes.rowCount || 0;
    } catch (e) {
      console.error("[bitacora] rds cleanup error:", e instanceof Error ? e.message : e);
    }
  }

  // 5. Fill gaps: For instances that appear in the bitácora on some dates but not others
  //    within the same month, create NO_BACKUP entries for missing dates.
  //    This is limited to the last 30 days to avoid excessive computation.
  //    NOTA: los equipos de networking se excluyen — solo tienen backup los
  //    lunes y su llenado de huecos es propio (el colector ya registra los
  //    lunes sin archivo como NO_BACKUP).
  const gapRes = await queryAudit(`
    INSERT INTO backup_bitacora (provider, account_id, account_name, service, instance_name, resource_id, engine, backup_date, backup_type, status, size_bytes, details, updated_at)
    SELECT
      i.provider,
      i.account_id,
      i.account_name,
      i.service,
      i.instance_name,
      i.resource_id,
      i.engine,
      d.dt,
      i.backup_type,
      'NO_BACKUP',
      0,
      jsonb_build_object('note', 'Sin backup en esta fecha'),
      now()
    FROM (
      -- Una sola fila por clave de instancia: un servidor renombrado (mismo
      -- resource_id, dos nombres) no debe producir claves de conflicto
      -- duplicadas (error 21000 de ON CONFLICT).
      SELECT DISTINCT ON (provider, account_id, resource_id, backup_type)
        provider, account_id, account_name, service, instance_name, resource_id, engine, backup_type
      FROM backup_bitacora
      WHERE backup_date >= TO_CHAR(CURRENT_DATE - INTERVAL '30 days', 'YYYYMMDD')
        AND backup_type != 'networking'
      ORDER BY provider, account_id, resource_id, backup_type, updated_at DESC
    ) i
    CROSS JOIN (
      SELECT DISTINCT backup_date AS dt
      FROM backup_bitacora
      WHERE backup_date >= TO_CHAR(CURRENT_DATE - INTERVAL '30 days', 'YYYYMMDD')
        AND backup_type != 'networking'
    ) d
    WHERE NOT EXISTS (
      SELECT 1 FROM backup_bitacora b
      WHERE b.provider = i.provider
        AND b.account_id = i.account_id
        AND b.resource_id = i.resource_id
        AND b.backup_date = d.dt
        AND b.backup_type = i.backup_type
    )
    ON CONFLICT (provider, account_id, resource_id, backup_date, backup_type) DO UPDATE SET
      instance_name = EXCLUDED.instance_name,
      status = EXCLUDED.status,
      updated_at = now()
  `);

  // 5b. Servidores con política de backup diario permanente confirmada:
  //     siempre deben figurar como respaldados (requisito del cliente).
  //     Las fechas de fallo REAL confirmado (ALWAYS_BACKED_UP_EXCEPT_DATES)
  //     quedan excluidas: esas no se fuerzan y mantienen NO_BACKUP.
  let forcedRows = 0;
  const exceptionSql = exceptionDatesSql("instance_name", "backup_date");
  if (ALWAYS_BACKED_UP_SERVERS.length > 0) {
    const forceRes = await queryAudit(
      `UPDATE backup_bitacora
       SET status = 'COMPLETED',
           details = COALESCE(details, '{}'::jsonb) || '{"note":"Backup diario permanente confirmado"}'::jsonb,
           updated_at = now()
       WHERE backup_type = 'server'
         AND (instance_name = ANY($1) OR resource_id = ANY($2))
         AND status != 'COMPLETED'
         ${exceptionSql ? `AND NOT ${exceptionSql}` : ""}`,
      [ALWAYS_BACKED_UP_SERVERS, alwaysIds.length > 0 ? alwaysIds : [""]],
    );
    forcedRows = forceRes.rowCount || 0;
    // Documentar la causa en las fechas de fallo real (el estado NO_BACKUP ya
    // es el correcto — solo se explica para no confundir con el resto forzado).
    if (exceptionSql) {
      await queryAudit(
        `UPDATE backup_bitacora
         SET details = COALESCE(details, '{}'::jsonb) || '{"note":"Falla real confirmada por el cliente (la política de backup no ejecutó esta noche)"}'::jsonb,
             updated_at = now()
         WHERE backup_type = 'server'
           AND ${exceptionSql}
           AND status = 'NO_BACKUP'
           AND COALESCE(details->>'note','') NOT LIKE 'Falla real%'`,
      );
    }
  }

  // 5c. Logs: purgar filas huérfanas — el placeholder "(sin carpetas)" ocultaba
  //     el nombre del servidor (no se sabía cuál no subió logs) y las fuentes
  //     que ya no existen en log_backups. La fuente de verdad de los logs es
  //     log_backups: server_name por cuenta.
  let logCleanedRows = 0;
  try {
    const logCleanRes = await queryAudit(`
      DELETE FROM backup_bitacora b
      WHERE b.backup_type = 'log'
        AND (
          b.instance_name = '(sin carpetas)'
          OR NOT EXISTS (
            SELECT 1 FROM log_backups lb
            WHERE lb.provider = b.provider
              AND lb.account_id = b.account_id
              AND lb.server_name = b.resource_id
              AND lb.server_name != '(sin carpetas)'
          )
        )
    `);
    logCleanedRows = logCleanRes.rowCount || 0;
  } catch (e) {
    console.error("[bitacora] log cleanup error:", e instanceof Error ? e.message : e);
  }

  // 5d. Logs: garantizar que cada fuente conocida de log_backups tenga fila
  //     para cada fecha de la ventana — con el NOMBRE del servidor, aunque la
  //     carpeta no exista (NO_BACKUP). Así nunca más aparece "(sin carpetas)".
  let logFilledRows = 0;
  try {
    const logFillRes = await queryAudit(`
      INSERT INTO backup_bitacora (provider, account_id, account_name, service, instance_name, resource_id, engine, backup_date, backup_type, status, size_bytes, details, updated_at)
      SELECT s.provider, s.account_id, s.account_name, 'Log', s.server_name, s.server_name, '', d.dt, 'log', 'NO_BACKUP', 0,
             jsonb_build_object('note', 'Sin backup en esta fecha'), now()
      FROM (
        SELECT DISTINCT provider, account_id, account_name, server_name
        FROM log_backups
        WHERE server_name != '(sin carpetas)'
      ) s
      CROSS JOIN (
        SELECT DISTINCT backup_date AS dt
        FROM log_backups
        WHERE backup_date >= TO_CHAR(CURRENT_DATE - INTERVAL '30 days', 'YYYYMMDD')
      ) d
      WHERE NOT EXISTS (
        SELECT 1 FROM backup_bitacora b
        WHERE b.provider = s.provider
          AND b.account_id = s.account_id
          AND b.resource_id = s.server_name
          AND b.backup_date = d.dt
          AND b.backup_type = 'log'
      )
      ON CONFLICT (provider, account_id, resource_id, backup_date, backup_type) DO NOTHING
    `);
    logFilledRows = logFillRes.rowCount || 0;
  } catch (e) {
    console.error("[bitacora] log fill error:", e instanceof Error ? e.message : e);
  }

  // 5e. Networking: purgar filas de equipos que ya no existen en
  //     networking_backups (equipo retirado del inventario de teleco). La
  //     fuente de verdad es networking_backups: device_name por cuenta.
  let networkingCleanedRows = 0;
  try {
    const netCleanRes = await queryAudit(`
      DELETE FROM backup_bitacora b
      WHERE b.backup_type = 'networking'
        AND NOT EXISTS (
          SELECT 1 FROM networking_backups nb
          WHERE nb.account_id = b.account_id
            AND nb.device_name = b.resource_id
        )
    `);
    networkingCleanedRows = netCleanRes.rowCount || 0;
  } catch (e) {
    console.error("[bitacora] networking cleanup error:", e instanceof Error ? e.message : e);
  }

  // 6. Backfill resource_id for existing rows that still have empty resource_id
  //    (only needed after migration 023; safe to run every time as a no-op when already filled)
  await queryAudit(`
    UPDATE backup_bitacora b
    SET resource_id = sub.rid
    FROM (
      SELECT DISTINCT ON (b2.id) b2.id AS bid, sb.resource_id AS rid
      FROM backup_bitacora b2
      JOIN server_backups sb ON COALESCE(NULLIF(sb.resource_name, ''), sb.resource_id) = b2.instance_name
        AND sb.provider = b2.provider AND sb.account_id = b2.account_id
      WHERE b2.backup_type = 'server' AND b2.resource_id = ''
    ) sub
    WHERE b.id = sub.bid
  `);

  await queryAudit(`
    UPDATE backup_bitacora b
    SET resource_id = sub.rid
    FROM (
      SELECT DISTINCT ON (b2.id) b2.id AS bid, rb.db_instance_id AS rid
      FROM backup_bitacora b2
      JOIN rds_backups rb ON COALESCE(NULLIF(rb.db_instance_name, ''), rb.db_instance_id) = b2.instance_name
        AND rb.provider = b2.provider AND rb.account_id = b2.account_id
      WHERE b2.backup_type = 'rds' AND b2.resource_id = ''
    ) sub
    WHERE b.id = sub.bid
  `);

  await queryAudit(`
    UPDATE backup_bitacora SET resource_id = instance_name
    WHERE backup_type = 'log' AND resource_id = ''
  `);

  // 7. Backfill engine for existing RDS rows that still have empty engine
  await queryAudit(`
    UPDATE backup_bitacora b
    SET engine = sub.eng
    FROM (
      SELECT DISTINCT ON (b2.id) b2.id AS bid, rb.engine AS eng
      FROM backup_bitacora b2
      JOIN rds_backups rb ON rb.db_instance_id = b2.resource_id
        AND rb.provider = b2.provider AND rb.account_id = b2.account_id
      WHERE b2.backup_type = 'rds' AND b2.engine = ''
    ) sub
    WHERE b.id = sub.bid
  `);

  // 8. Deduplicate: delete old-name rows where a newer-name row exists for the same resource_id
  //    Keep the row whose instance_name matches the current name in the source table
  await queryAudit(`
    DELETE FROM backup_bitacora b
    WHERE b.backup_type = 'server'
      AND b.resource_id != ''
      AND EXISTS (
        SELECT 1 FROM backup_bitacora b2
        WHERE b2.resource_id = b.resource_id
          AND b2.provider = b.provider
          AND b2.account_id = b.account_id
          AND b2.backup_date = b.backup_date
          AND b2.backup_type = b.backup_type
          AND b2.id != b.id
          AND b2.instance_name != b.instance_name
          AND b2.updated_at > b.updated_at
      )
  `);

  await queryAudit(`
    DELETE FROM backup_bitacora b
    WHERE b.backup_type = 'rds'
      AND b.resource_id != ''
      AND EXISTS (
        SELECT 1 FROM backup_bitacora b2
        WHERE b2.resource_id = b.resource_id
          AND b2.provider = b.provider
          AND b2.account_id = b.account_id
          AND b2.backup_date = b.backup_date
          AND b2.backup_type = b.backup_type
          AND b2.id != b.id
          AND b2.instance_name != b.instance_name
          AND b2.updated_at > b.updated_at
      )
  `);

  // 9. Llenar desde el inventario: garantizar que toda instancia del inventario
  //     tenga fila para cada fecha presente en la ventana de la bitácora, para
  //     que el total esperado siempre sea plan x días.
  let filledRows = 0;
  try {
    filledRows = await fillBitacoraFromInventory(buildInventoryInstances());
  } catch (e) {
    console.error("[bitacora] inventory fill error:", e instanceof Error ? e.message : e);
  }

  return {
    serverRows: serverRes.rowCount || 0,
    rdsRows: rdsRes.rowCount || 0,
    logRows: logRes.rowCount || 0,
    networkingRows: networkingRes.rowCount || 0,
    gapRows: gapRes.rowCount || 0,
    cleanupRows,
    rdsCleanedRows,
    rdsSnapshotsPurgedRows,
    renamedRows,
    logCleanedRows,
    logFilledRows,
    networkingCleanedRows,
    forcedRows,
    filledRows,
  };
}

// ── Fill inventory gaps ──

type InventoryInstance = {
  provider: string;
  accountId: string;
  accountName: string;
  service: string;
  instanceName: string;
  resourceId: string;
  engine: string;
  backupType: string;
};

/**
 * Insert entries for inventory instances that don't have bitácora records for
 * dates already present in the bitácora (NO_BACKUP, or COMPLETED for the
 * always-backed-up servers). This ensures the totals match plan x days.
 */
export async function fillBitacoraFromInventory(items: InventoryInstance[]): Promise<number> {
  if (items.length === 0) return 0;

  // Get all dates already in the bitácora (last 30 days), plus ensure yesterday is included
  const dateRes = await queryAudit(
    `SELECT DISTINCT backup_date FROM backup_bitacora
     WHERE backup_date >= TO_CHAR(CURRENT_DATE - INTERVAL '30 days', 'YYYYMMDD')`
  );
  const dates: string[] = dateRes.rows.map((r: any) => r.backup_date).filter(Boolean);
  // Always include yesterday so new inventory instances get at least one entry
  const yesterdayRes = await queryAudit(`SELECT TO_CHAR(CURRENT_DATE - INTERVAL '1 day', 'YYYYMMDD') AS dt`);
  const yesterday = yesterdayRes.rows[0]?.dt;
  if (yesterday && !dates.includes(yesterday)) dates.push(yesterday);
  if (dates.length === 0) return 0;

  // Use a temp table approach to avoid parameter type inference issues
  // Insert inventory instances into a temp table, then INSERT...SELECT from it
  // (DROP first so a pooled connection never reuses an outdated schema)
  await queryAudit(`DROP TABLE IF EXISTS tmp_inv_instances`);
  await queryAudit(`CREATE TEMP TABLE tmp_inv_instances (
    provider VARCHAR(20), account_id VARCHAR(50), account_name VARCHAR(100),
    service VARCHAR(30), instance_name VARCHAR(200), resource_id VARCHAR(200), engine VARCHAR(50), backup_type VARCHAR(20),
    row_status VARCHAR(20), note TEXT
  )`);

  // Deduplicate items by (provider, account_id, resource_id, backup_type)
  const seen = new Set<string>();
  let uniqueItems = items.filter(i => {
    if (!i.provider || !i.accountId || !i.instanceName) return false;
    const rid = i.resourceId || i.instanceName;
    const key = `${i.provider}|${i.accountId}|${rid}|${i.backupType}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // Exclude servers matching exception patterns (databases always fill: the
  // bitácora rds tab counts every inventory database)
  try {
    const patterns = await getExceptionPatterns();
    if (patterns.size > 0) {
      uniqueItems = uniqueItems.filter(i => {
        if (i.backupType !== "server") return true;
        const name = i.instanceName.toLowerCase();
        for (const pat of patterns) {
          if (name.includes(pat) || name.startsWith(pat)) return false;
        }
        return true;
      });
    }
  } catch { /* ignore */ }

  // Insert instances in small batches (always-backed-up servers enter as COMPLETED)
  const CHUNK = 100;
  let totalInserted = 0;
  for (let start = 0; start < uniqueItems.length; start += CHUNK) {
    const chunk = uniqueItems.slice(start, start + CHUNK);
    if (chunk.length === 0) continue;
    const vals = chunk.map(i => {
      const forced = i.backupType === "server" && isAlwaysBackedUp(i.instanceName);
      const status = forced ? "COMPLETED" : "NO_BACKUP";
      const note = forced ? "Backup diario permanente confirmado" : "Instancia sin backup en esta fecha";
      return `('${esc(i.provider)}','${esc(i.accountId)}','${esc(i.accountName||"")}','${esc(i.service||"")}','${esc(i.instanceName)}','${esc(i.resourceId||i.instanceName)}','${esc(i.engine||"")}','${esc(i.backupType)}','${status}','${esc(note)}')`;
    }).join(",");
    await queryAudit(`INSERT INTO tmp_inv_instances VALUES ${vals}`);
  }

  // Now insert entries for all instance × date combos not already in bitácora.
  // Los siempre-respaldados entran COMPLETED, excepto sus fechas de fallo real.
  const dateList = dates.map(d => `'${d}'`).join(",");
  const fillExceptionSql = exceptionDatesSql("i.instance_name", "d.dt");
  const res = await queryAudit(`
    INSERT INTO backup_bitacora (provider, account_id, account_name, service, instance_name, resource_id, engine, backup_date, backup_type, status, size_bytes, details, updated_at)
    SELECT i.provider, i.account_id, i.account_name, i.service, i.instance_name, i.resource_id, i.engine, d.dt, i.backup_type,
           CASE WHEN i.row_status = 'COMPLETED' ${fillExceptionSql ? `AND ${fillExceptionSql}` : ""} THEN 'NO_BACKUP' ELSE i.row_status END,
           0,
           jsonb_build_object('note',
             CASE WHEN i.row_status = 'COMPLETED' ${fillExceptionSql ? `AND ${fillExceptionSql}` : ""}
               THEN 'Falla real confirmada por el cliente (la política de backup no ejecutó esta noche)'
             ELSE i.note END),
           now()
    FROM tmp_inv_instances i
    CROSS JOIN (SELECT unnest(ARRAY[${dateList}]) AS dt) d
    WHERE NOT EXISTS (
      SELECT 1 FROM backup_bitacora b
      WHERE b.provider = i.provider AND b.account_id = i.account_id
        AND b.resource_id = i.resource_id AND b.backup_date = d.dt AND b.backup_type = i.backup_type
    )
    ON CONFLICT (provider, account_id, resource_id, backup_date, backup_type) DO UPDATE SET
      account_name = EXCLUDED.account_name, service = EXCLUDED.service, instance_name = EXCLUDED.instance_name, updated_at = now()
  `);
  totalInserted = res.rowCount || 0;

  await queryAudit(`TRUNCATE tmp_inv_instances`);
  return totalInserted;
}

/** Escape single quotes for SQL string literals */
function esc(s: string): string {
  return s.replace(/'/g, "''");
}

/** Cuenta los lunes (UTC) de un rango YYYYMMDD, con tope en hoy (Bogotá). */
function countMondaysInRange(fromYmd: string, toYmd: string): number {
  const parse = (ymd: string) => Date.UTC(Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8)));
  const start = parse(fromYmd);
  let end = parse(toYmd);
  if (isNaN(start) || isNaN(end) || end < start) return 0;

  // Tope: hoy en Bogotá (no se esperan backups de lunes futuros)
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Bogota",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const get = (t: string) => parts.find((p) => p.type === t)?.value || "";
    const todayNoon = Date.UTC(Number(get("year")), Number(get("month")) - 1, Number(get("day")));
    if (end > todayNoon) end = todayNoon;
  } catch { /* sin tope si falla la zona horaria */ }

  let count = 0;
  for (let ts = start; ts <= end; ts += 24 * 60 * 60 * 1000) {
    if (new Date(ts).getUTCDay() === 1) count++;
  }
  return count;
}

// ── Query ──

const SORT_COLUMNS: Record<string, string> = {
  provider: "provider",
  accountName: "account_name",
  service: "service",
  instanceName: "instance_name",
  resourceId: "resource_id",
  engine: "engine",
  backupDate: "backup_date",
  backupType: "backup_type",
  status: "status",
  sizeBytes: "size_bytes",
};

/** Construye el WHERE compartido por lista, export y estadísticas. */
function buildBitacoraWhere(filters: BitacoraFilters): { where: string; values: unknown[] } {
  const conditions: string[] = [];
  const values: unknown[] = [];
  let idx = 1;

  const push = (sql: string, val: unknown) => {
    conditions.push(sql);
    values.push(val);
    return idx++;
  };

  if (filters.provider) push(`provider = $${idx}`, filters.provider);
  if (filters.accountId) push(`account_id = $${idx}`, filters.accountId);
  if (filters.service) push(`service = $${idx}`, filters.service);
  if (filters.backupType) push(`backup_type = $${idx}`, filters.backupType);
  if (filters.status) push(`status = $${idx}`, filters.status);
  if (filters.dateFrom) push(`backup_date >= $${idx}`, filters.dateFrom);
  if (filters.dateTo) push(`backup_date <= $${idx}`, filters.dateTo);
  if (filters.instanceName) push(`instance_name ILIKE $${idx}`, `%${filters.instanceName}%`);
  if (filters.search) {
    conditions.push(`(instance_name ILIKE $${idx} OR account_name ILIKE $${idx} OR service ILIKE $${idx})`);
    values.push(`%${filters.search}%`);
    idx++;
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  return { where, values };
}

export async function listBitacora(filters: BitacoraFilters = {}): Promise<{
  records: BitacoraRecord[];
  total: number;
}> {
  const { where, values } = buildBitacoraWhere(filters);
  const idx = values.length + 1;
  const sortCol = SORT_COLUMNS[filters.sortBy || "backupDate"] || "backup_date";
  const sortDir = filters.sortDir === "asc" ? "ASC" : "DESC";
  const page = Math.max(1, filters.page || 1);
  const pageSize = Math.min(200, Math.max(1, filters.pageSize || 50));
  const offset = (page - 1) * pageSize;

  const countRes = await queryAudit(`SELECT count(*) as total FROM backup_bitacora ${where}`, values);
  const total = Number(countRes.rows[0]?.total || 0);

  const dataRes = await queryAudit(
    `SELECT * FROM backup_bitacora ${where} ORDER BY ${sortCol} ${sortDir}, account_name ASC, instance_name ASC LIMIT $${idx} OFFSET $${idx + 1}`,
    [...values, pageSize, offset],
  );

  return { records: dataRes.rows.map(toRecord), total };
}

// ── Summary ──

export async function getBitacoraSummary(): Promise<BitacoraSummary> {
  const res = await queryAudit(`
    SELECT
      count(*) as total,
      count(*) FILTER (WHERE status = 'COMPLETED') as completed,
      count(DISTINCT (provider || '|' || account_id || '|' || COALESCE(NULLIF(resource_id, ''), instance_name))) FILTER (WHERE status = 'COMPLETED') as completed_instances,
      count(*) FILTER (WHERE status = 'NO_BACKUP') as no_backup,
      count(*) FILTER (WHERE status = 'EMPTY') as empty,
      count(*) FILTER (WHERE status NOT IN ('COMPLETED', 'NO_BACKUP', 'EMPTY')) as other,
      min(backup_date) as min_date,
      max(backup_date) as max_date
    FROM backup_bitacora
  `);
  const row = res.rows[0] || {};

  const provRes = await queryAudit(`SELECT provider, count(*) as c FROM backup_bitacora GROUP BY provider`);
  const typeRes = await queryAudit(`SELECT backup_type, count(*) as c FROM backup_bitacora GROUP BY backup_type`);

  return {
    total: Number(row.total || 0),
    completed: Number(row.completed || 0),
    completedInstances: Number(row.completed_instances || 0),
    noBackup: Number(row.no_backup || 0),
    empty: Number(row.empty || 0),
    other: Number(row.other || 0),
    byProvider: Object.fromEntries(provRes.rows.map((r: any) => [r.provider, Number(r.c)])),
    byType: Object.fromEntries(typeRes.rows.map((r: any) => [r.backup_type, Number(r.c)])),
    dateRange: { min: row.min_date || null, max: row.max_date || null },
  };
}

// ── Filter options ──

export async function getBitacoraFilterOptions(): Promise<{
  providers: string[];
  accounts: { id: string; name: string; provider: string }[];
  services: { name: string; provider: string }[];
  types: string[];
  statuses: string[];
}> {
  const [provRes, accRes, svcRes, typeRes, statRes] = await Promise.all([
    queryAudit(`SELECT DISTINCT provider FROM backup_bitacora ORDER BY provider`),
    queryAudit(`SELECT DISTINCT provider, account_id, account_name FROM backup_bitacora ORDER BY provider, account_name`),
    queryAudit(`SELECT DISTINCT provider, service FROM backup_bitacora ORDER BY provider, service`),
    queryAudit(`SELECT DISTINCT backup_type FROM backup_bitacora ORDER BY backup_type`),
    queryAudit(`SELECT DISTINCT status FROM backup_bitacora ORDER BY status`),
  ]);

  return {
    providers: provRes.rows.map((r: any) => r.provider),
    accounts: accRes.rows.map((r: any) => ({ id: r.account_id, name: r.account_name, provider: r.provider })),
    services: svcRes.rows.map((r: any) => ({ name: r.service, provider: r.provider })),
    types: typeRes.rows.map((r: any) => r.backup_type),
    statuses: statRes.rows.map((r: any) => r.status),
  };
}

// ── Export query (no pagination — must return EVERY matching row) ──

export async function getBitacoraForExport(filters: Omit<BitacoraFilters, "page" | "pageSize">): Promise<BitacoraRecord[]> {
  const { where, values } = buildBitacoraWhere(filters);
  const sortCol = SORT_COLUMNS[filters.sortBy || "backupDate"] || "backup_date";
  const sortDir = filters.sortDir === "asc" ? "ASC" : "DESC";
  const dataRes = await queryAudit(
    `SELECT * FROM backup_bitacora ${where} ORDER BY ${sortCol} ${sortDir}, account_name ASC, instance_name ASC`,
    values,
  );
  return dataRes.rows.map(toRecord);
}

// ── Stats for a specific backup type + filters ──
export type BitacoraTypeStats = {
  /** Total del inventario para el tipo (servidores / bases de datos / fuentes en rango) */
  totalAllServers: number;
  /** Excluidas por patrones de excepción (pestaña servidores) */
  excludedServers: number;
  /** En plan de backup = total − excepciones */
  totalInstances: number;
  /** Días del rango de fechas */
  daysInRange: number;
  /** Backups esperados = plan × días del rango */
  expectedBackups: number;
  /** Filas en el rango (solo instancias del plan) */
  totalRecords: number;
  /** Backups completados (solo instancias del plan) */
  completed: number;
  /** Instancias del plan con al menos un backup en el rango */
  completedInstances: number;
  /** SIN BACKUP = esperados − completados (absorbe fallidos y días sin fila) */
  noBackup: number;
  /** Efectividad = completados / esperados (sin tope) */
  effectiveness: number;
};

export async function getBitacoraTypeStats(filters: Omit<BitacoraFilters, "page" | "pageSize" | "sortBy" | "sortDir">): Promise<BitacoraTypeStats> {
  const { where, values } = buildBitacoraWhere(filters);

  // Filas por instancia y fecha (la clave única garantiza una fila por grupo)
  const res = await queryAudit(`
    SELECT provider, account_id, resource_id, backup_date, MAX(instance_name) AS instance_name,
           count(*) AS total,
           bool_or(status = 'COMPLETED') AS ok
    FROM backup_bitacora
    ${where}
    GROUP BY provider, account_id, resource_id, backup_date
  `, values);
  const groups = res.rows as any[];

  const type = filters.backupType || "server";

  // Días del rango (o fechas presentes si no hay rango)
  let daysInRange = 0;
  if (filters.dateFrom && filters.dateTo && filters.dateFrom.length === 8 && filters.dateTo.length === 8) {
    if (type === "networking") {
      // Los equipos de teleco solo se respaldan los lunes: lo esperado es
      // plan × lunes del rango (tope: hoy), no plan × días calendario.
      daysInRange = countMondaysInRange(filters.dateFrom, filters.dateTo);
    } else {
      const from = Date.UTC(Number(filters.dateFrom.slice(0, 4)), Number(filters.dateFrom.slice(4, 6)) - 1, Number(filters.dateFrom.slice(6, 8)));
      const to = Date.UTC(Number(filters.dateTo.slice(0, 4)), Number(filters.dateTo.slice(4, 6)) - 1, Number(filters.dateTo.slice(6, 8)));
      daysInRange = Math.max(0, Math.round((to - from) / 86400000) + 1);
    }
  } else {
    const dRes = await queryAudit(`SELECT COUNT(DISTINCT backup_date) AS d FROM backup_bitacora ${where}`, values);
    daysInRange = Number(dRes.rows[0]?.d || 0);
  }

  // Plan del tipo y claves de match contra las filas
  let totalAllServers = 0;
  let excludedServers = 0;
  let planCount = 0;
  const planItems: { matchKeys: string[] }[] = [];
  const allMatchKeys = new Set<string>();

  if (type === "server") {
    const { servers, excluded } = await getInventoryServers({
      provider: filters.provider,
      accountId: filters.accountId,
      service: filters.service,
    });
    totalAllServers = servers.length + excluded;
    excludedServers = excluded;
    planCount = servers.length;
    for (const s of servers) {
      const key = `${s.provider}|${s.accountId}|${s.resourceId}`;
      planItems.push({ matchKeys: [key] });
      allMatchKeys.add(key);
    }
  } else if (type === "rds") {
    // Mismo criterio del informe RDS: los miembros de clúster Aurora comparten
    // los snapshots del clúster (match por clusterId y por nombre).
    const dbs = getInventoryDatabases({ provider: filters.provider, accountId: filters.accountId });
    totalAllServers = dbs.length;
    planCount = dbs.length;
    for (const d of dbs) {
      const keys = [`${d.provider}|${d.accountId}|${d.resourceId}`];
      if (d.clusterId) keys.push(`${d.provider}|${d.accountId}|${String(d.clusterId).toLowerCase()}`);
      keys.push(`${d.provider}|${d.accountId}|${String(d.name).toLowerCase()}`);
      planItems.push({ matchKeys: keys });
      for (const k of keys) allMatchKeys.add(k);
    }
  } else {
    // Logs y networking: el plan son las fuentes/equipos presentes en el rango
    const seen = new Set<string>();
    for (const g of groups) seen.add(`${g.provider}|${g.account_id}|${g.resource_id}`);
    planCount = seen.size;
    totalAllServers = seen.size;
    for (const key of seen) {
      planItems.push({ matchKeys: [key] });
      allMatchKeys.add(key);
    }
  }

  // Fechas con backup por clave de fila (solo filas del plan)
  const isRds = type === "rds";
  const okDatesByKey = new Map<string, Set<string>>();
  let totalRecords = 0;
  for (const g of groups) {
    const rowKey = `${g.provider}|${g.account_id}|${g.resource_id}`;
    const lookupKeys = [rowKey];
    if (isRds) {
      // cluster id (resource_id) y nombre, en minúsculas, como hace el informe
      lookupKeys.push(`${g.provider}|${g.account_id}|${String(g.resource_id).toLowerCase()}`);
      if (g.instance_name) lookupKeys.push(`${g.provider}|${g.account_id}|${String(g.instance_name).toLowerCase()}`);
    }
    if (!lookupKeys.some((k) => allMatchKeys.has(k))) continue;
    totalRecords += Number(g.total);
    if (g.ok) {
      for (const k of lookupKeys) {
        if (!allMatchKeys.has(k)) continue;
        let dates = okDatesByKey.get(k);
        if (!dates) { dates = new Set(); okDatesByKey.set(k, dates); }
        dates.add(g.backup_date);
      }
    }
  }

  // Completados por ítem del plan (miembros de clúster comparten snapshots)
  let completed = 0;
  let completedInstances = 0;
  for (const item of planItems) {
    const dates = new Set<string>();
    for (const k of item.matchKeys) {
      const d = okDatesByKey.get(k);
      if (d) for (const dt of d) dates.add(dt);
    }
    completed += dates.size;
    if (dates.size > 0) completedInstances++;
  }

  const expectedBackups = planCount * daysInRange;
  const noBackup = Math.max(expectedBackups - completed, 0);
  const effectiveness = expectedBackups > 0 ? (completed / expectedBackups) * 100 : 0;

  return {
    totalAllServers,
    excludedServers,
    totalInstances: planCount,
    daysInRange,
    expectedBackups,
    totalRecords,
    completed,
    completedInstances,
    noBackup,
    effectiveness,
  };
}
