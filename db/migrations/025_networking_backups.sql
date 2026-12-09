-- 025: Backups de configuración de equipos de telecomunicaciones (FortiGate / pfSense)
-- Los respaldos se suben a S3 todos los lunes a las 6 AM (hora Colombia) bajo
-- el prefijo {tipo}/{equipo}/{YYYY}/{MM}/{DD}/ y se retienen indefinidamente.

CREATE TABLE IF NOT EXISTS networking_backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider varchar(32) NOT NULL DEFAULT 'AWS' CHECK (provider IN ('AWS', 'HUAWEI CLOUD')),
  account_id varchar(128) NOT NULL,
  account_name varchar(256) NOT NULL DEFAULT 'N/A',
  region varchar(64) NOT NULL DEFAULT '',
  bucket_name varchar(256) NOT NULL DEFAULT '',
  device_type varchar(32) NOT NULL DEFAULT 'fortigate',   -- fortigate | pfsense
  device_name varchar(256) NOT NULL DEFAULT '',           -- carpeta del equipo en S3
  backup_date varchar(8) NOT NULL,                        -- YYYYMMDD (lunes)
  file_name varchar(512) NOT NULL DEFAULT '',
  size_bytes bigint NOT NULL DEFAULT 0,
  status varchar(64) NOT NULL DEFAULT 'UNKNOWN',          -- COMPLETED | NO_BACKUP | EMPTY
  raw jsonb NOT NULL DEFAULT '{}'::jsonb,
  collected_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT networking_backups_unique_entry UNIQUE (account_id, bucket_name, device_type, device_name, backup_date)
);

CREATE INDEX IF NOT EXISTS networking_backups_provider_idx ON networking_backups (provider);
CREATE INDEX IF NOT EXISTS networking_backups_account_idx ON networking_backups (account_id, account_name);
CREATE INDEX IF NOT EXISTS networking_backups_date_idx ON networking_backups (backup_date DESC);
CREATE INDEX IF NOT EXISTS networking_backups_status_idx ON networking_backups (status);
CREATE INDEX IF NOT EXISTS networking_backups_device_idx ON networking_backups (device_type, device_name);
CREATE INDEX IF NOT EXISTS networking_backups_search_idx ON networking_backups
  USING gin (to_tsvector('simple', coalesce(device_name, '') || ' ' || coalesce(account_name, '') || ' ' || coalesce(bucket_name, '') || ' ' || coalesce(file_name, '')));
