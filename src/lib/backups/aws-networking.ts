import {
  S3Client,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { getUniqueAWSAccounts } from "@/lib/aws/accounts";
import type { BackupAccountResult } from "./types";

/**
 * Backups de configuración de equipos de telecomunicaciones (FortiGate / pfSense).
 *
 * Los respaldos se generan todos los lunes a las 6 AM (hora Colombia) y se
 * suben a un bucket S3 por cuenta, bajo el prefijo:
 *   {tipo}/{equipo}/{YYYY}/{MM}/{DD}/fortigate_config_YYYY-MM-DD_HHMMSS.conf
 *   {tipo}/{equipo}/{YYYY}/{MM}/{DD}/pfsense_config_YYYY-MM-DD_HHMMSS.xml
 *
 * La cuenta indicada es la dueña del bucket: se usan sus credenciales para
 * listar los objetos.
 */

export type NormalizedNetworkingBackup = {
  provider: "AWS" | "HUAWEI CLOUD";
  accountId: string;
  accountName: string;
  region: string;
  bucketName: string;
  deviceType: "fortigate" | "pfsense";
  deviceName: string;
  backupDate: string; // YYYYMMDD (lunes)
  fileName: string;
  sizeBytes: number;
  status: string; // COMPLETED | NO_BACKUP | EMPTY
  raw: Record<string, unknown>;
};

type TelecoDevice = {
  /** Tipo de equipo (carpeta raíz del prefijo en S3). */
  type: "fortigate" | "pfsense";
  /** Carpeta del equipo dentro del bucket. */
  folder: string;
  /** Etiqueta para mostrar en informes/UI. */
  label: string;
};

type TelecoAccountConfig = {
  bucket: string;
  region: string;
  devices: TelecoDevice[];
};

/** Lunes del primer backup disponible en los buckets (confirmado por el cliente). */
export const TELECO_BACKUPS_START_DATE = "2026-12-07";

/**
 * Mapa cuenta AWS → bucket(s) de backups de teleco y equipos respaldados.
 * La clave es el nombre de la cuenta (AWS_ACCOUNT_i_NAME).
 */
const TELECO_BACKUP_CONFIG: Record<string, TelecoAccountConfig> = {
  "invictus-santander": {
    bucket: "backups-teleco-laperla",
    region: "us-east-1",
    devices: [{ type: "fortigate", folder: "invictussantander", label: "FortiGate Santander" }],
  },
  "invictus-huila": {
    bucket: "backups-teleco-suchance",
    region: "us-east-1",
    devices: [{ type: "fortigate", folder: "invictushuila", label: "FortiGate Huila" }],
  },
  "invictus-cauca": {
    bucket: "backups-teleco-acertemos",
    region: "us-east-1",
    devices: [{ type: "fortigate", folder: "invictuscauca", label: "FortiGate Cauca" }],
  },
  "invictus-tolima": {
    bucket: "backups-teleco-seapto",
    region: "us-east-1",
    devices: [{ type: "fortigate", folder: "invictustolima", label: "FortiGate Tolima" }],
  },
  "invictus-boyaca": {
    bucket: "backups-teleco-jer",
    region: "us-east-1",
    devices: [{ type: "fortigate", folder: "invictusboyaca", label: "FortiGate Boyacá" }],
  },
  "invictus-antioquia": {
    bucket: "backups-teleco-reditos",
    region: "us-east-1",
    devices: [
      { type: "fortigate", folder: "invictusantioquia", label: "FortiGate Antioquia" },
      { type: "fortigate", folder: "invictusantioquiaoregon", label: "FortiGate Antioquia (Oregon)" },
    ],
  },
  "invictus-cap-antioquia": {
    bucket: "backups-teleco-invictus-capa-oregon",
    region: "us-west-2", // bucket en Oregon (validado con S3)
    devices: [{ type: "fortigate", folder: "invictuscapacitacionoregon", label: "FortiGate Capacitación (Oregon)" }],
  },
  "invictus-putumayo": {
    bucket: "backups-teleco-intired",
    region: "us-east-1",
    devices: [{ type: "fortigate", folder: "invictusputumayo", label: "FortiGate Putumayo" }],
  },
  "qa": {
    bucket: "backups-teleco-qa",
    region: "us-east-1",
    devices: [{ type: "fortigate", folder: "qa", label: "FortiGate QA" }],
  },
  "sharedservices": {
    bucket: "backups-teleco-sharedservice",
    region: "us-east-1",
    devices: [{ type: "pfsense", folder: "sharedservices", label: "pfSense SharedServices" }],
  },
  "networking": {
    bucket: "backups-teleco-ux",
    region: "us-east-1",
    devices: [
      { type: "fortigate", folder: "networking", label: "FortiGate Networking (principal)" },
      { type: "fortigate", folder: "azure-reditos", label: "FortiGate Networking (Azure Reditos)" },
      { type: "fortigate", folder: "huawei-mex-1", label: "FortiGate Networking (Huawei MEX 1)" },
      { type: "fortigate", folder: "huawei-mex-2", label: "FortiGate Networking (Huawei MEX 2)" },
    ],
  },
};

export const AWS_S3_TELECO_IAM_HINT =
  "La credencial AWS necesita el permiso s3:ListBucket para los buckets de backups de telecomunicaciones " +
  "(recomendado: política administrada AmazonS3ReadOnlyAccess).";

function isAccessError(error: any): boolean {
  const name = error?.name || "";
  const msg = `${error?.message || ""} ${error?.Code || ""}`;
  return (
    name === "AccessDeniedException" ||
    name === "UnauthorizedException" ||
    /not authorized|accessdenied|access denied|forbidden|403/i.test(msg)
  );
}

/** Error de región equivocada: S3 responde PermanentRedirect cuando el bucket vive en otra región. */
function isRegionError(error: any): boolean {
  return error?.name === "PermanentRedirect" || /must be addressed using the specified endpoint/i.test(`${error?.message || ""}`);
}

/** Fecha actual en Bogotá como { y, m, d } */
function bogotaToday(): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value || "";
  return { y: Number(get("year")), m: Number(get("month")), d: Number(get("day")) };
}

/**
 * Todos los lunes (YYYYMMDD) desde TELECO_BACKUPS_START_DATE hasta hoy en
 * Bogotá inclusive. Los backups de teleco solo existen los lunes a las 6 AM.
 */
export function getTelecoBackupMondays(): string[] {
  const start = new Date(`${TELECO_BACKUPS_START_DATE}T12:00:00Z`);
  const today = bogotaToday();
  const todayNoon = Date.UTC(today.y, today.m - 1, today.d, 12, 0, 0);
  const mondays: string[] = [];
  for (let ts = start.getTime(); ts <= todayNoon; ts += 7 * 24 * 60 * 60 * 1000) {
    const d = new Date(ts);
    // start es lunes: avanzar de 7 en 7 días conserva el día de la semana
    const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
    mondays.push(ymd);
  }
  return mondays;
}

/**
 * El lunes más reciente (<= hoy en Bogotá) en formato DayWindow-like:
 * ymd YYYYMMDD + etiqueta legible. Es la fecha que cubre el informe.
 */
export function getLatestMondayBogota(): { ymd: string; label: string } {
  const today = bogotaToday();
  const todayNoon = Date.UTC(today.y, today.m - 1, today.d, 12, 0, 0);
  const dow = new Date(todayNoon).getUTCDay(); // 0=dom, 1=lun
  const daysSinceMonday = (dow + 6) % 7; // lunes=0, martes=1, ..., domingo=6
  const mondayNoon = todayNoon - daysSinceMonday * 24 * 60 * 60 * 1000;
  const d = new Date(mondayNoon);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const label = d.toLocaleDateString("es-CO", {
    timeZone: "America/Bogota",
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
  return { ymd: `${y}${m}${dd}`, label };
}

/**
 * Lista los objetos de configuración bajo el prefijo de un equipo y fecha.
 * Devuelve el archivo más reciente (por LastModified) con su tamaño.
 */
async function listLatestConfigFile(
  client: S3Client,
  bucket: string,
  prefix: string,
): Promise<{ fileName: string; sizeBytes: number; lastModified: string | null } | null> {
  let continuationToken: string | undefined;
  let latest: { fileName: string; sizeBytes: number; lastModified: string | null } | null = null;

  do {
    const page = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );
    for (const obj of page.Contents || []) {
      const key = obj.Key || "";
      const fileName = key.split("/").pop() || "";
      if (!fileName) continue;
      const lastModified = obj.LastModified ? obj.LastModified.toISOString() : null;
      if (!latest || (lastModified && lastModified > (latest.lastModified || ""))) {
        latest = { fileName, sizeBytes: obj.Size || 0, lastModified };
      }
    }
    continuationToken = page.NextContinuationToken;
  } while (continuationToken);

  return latest;
}

/**
 * Recolecta los backups de teleco de todas las cuentas configuradas para
 * todos los lunes desde TELECO_BACKUPS_START_DATE hasta hoy.
 */
export async function collectAWSNetworkingBackups(): Promise<{
  records: NormalizedNetworkingBackup[];
  accounts: BackupAccountResult[];
}> {
  const accounts = getUniqueAWSAccounts();
  const records: NormalizedNetworkingBackup[] = [];
  const results: BackupAccountResult[] = [];

  const mondays = getTelecoBackupMondays();

  for (const account of accounts) {
    const config = TELECO_BACKUP_CONFIG[account.name.toLowerCase()];
    const base = {
      provider: "AWS" as const,
      accountId: account.id,
      accountName: account.name,
      region: config?.region || account.region,
    };

    if (!config) {
      results.push({ ...base, ok: true, vaults: 0, records: 0 });
      continue;
    }

    try {
      const client = new S3Client({
        region: config.region,
        credentials: { accessKeyId: account.accessKeyId, secretAccessKey: account.secretAccessKey },
      });

      let accountRecords = 0;

      for (const device of config.devices) {
        for (const ymd of mondays) {
          // Prefijo S3: {tipo}/{equipo}/{YYYY}/{MM}/{DD}/
          const datePrefix = `${ymd.slice(0, 4)}/${ymd.slice(4, 6)}/${ymd.slice(6, 8)}`;
          const prefix = `${device.type}/${device.folder}/${datePrefix}/`;

          const latest = await listLatestConfigFile(client, config.bucket, prefix);

          if (latest) {
            records.push({
              ...base,
              bucketName: config.bucket,
              deviceType: device.type,
              deviceName: device.folder,
              backupDate: ymd,
              fileName: latest.fileName,
              sizeBytes: latest.sizeBytes,
              status: latest.sizeBytes > 0 ? "COMPLETED" : "EMPTY",
              raw: {
                prefix,
                fileName: latest.fileName,
                sizeBytes: latest.sizeBytes,
                lastModified: latest.lastModified,
                deviceLabel: device.label,
              },
            });
          } else {
            // Lunes sin archivo de configuración: se registra para que el
            // informe lo muestre como SIN BACKUP (auditoría y control).
            records.push({
              ...base,
              bucketName: config.bucket,
              deviceType: device.type,
              deviceName: device.folder,
              backupDate: ymd,
              fileName: "",
              sizeBytes: 0,
              status: "NO_BACKUP",
              raw: { prefix, deviceLabel: device.label, note: "No se encontró archivo de configuración para esta fecha" },
            });
          }
          accountRecords++;
        }
      }

      results.push({ ...base, ok: true, vaults: 0, records: accountRecords });
    } catch (error: any) {
      results.push({
        ...base,
        ok: false,
        vaults: 0,
        records: 0,
        error: error?.message || "Error desconocido consultando S3 backups de teleco",
        permissionHint: isAccessError(error)
          ? AWS_S3_TELECO_IAM_HINT
          : isRegionError(error)
            ? `El bucket ${config.bucket} está en otra región: ajusta "region" en TELECO_BACKUP_CONFIG (${config.region}).`
            : undefined,
      });
    }
  }

  return { records, accounts: results };
}
