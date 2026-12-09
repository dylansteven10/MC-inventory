-- 024: Renombres de servidores de logs (nombre viejo → nombre nuevo).
-- Cuando un servidor se renombra (p.ej. ec2-autorizador-cauca-grupo →
-- ec2-acertemos-autorizador-1) la carpeta S3/OBS pasa a usar el nombre
-- nuevo, pero el roster histórico conserva el viejo y el informe lo
-- reportaba como SIN BACKUP. El informe detecta el renombre (match exacto
-- primero, luego fuzzy por palabras clave) y lo persiste aquí:
-- a partir de entonces el roster espera el nombre nuevo y el viejo deja
-- de contarse como faltante.

CREATE TABLE IF NOT EXISTS log_server_renames (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider varchar(32) NOT NULL CHECK (provider IN ('AWS', 'HUAWEI CLOUD')),
  account_id varchar(128) NOT NULL,
  account_name varchar(256) NOT NULL DEFAULT 'N/A',
  old_name varchar(512) NOT NULL,
  new_name varchar(512) NOT NULL,
  detected_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT log_server_renames_unique UNIQUE (provider, account_id, old_name)
);

CREATE INDEX IF NOT EXISTS log_server_renames_account_idx
  ON log_server_renames (provider, account_id, detected_at);
