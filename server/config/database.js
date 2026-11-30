const { Pool } = require("pg");
const bcrypt = require('bcryptjs');
const dotenv = require("dotenv");
const path = require('path');
const fs = require('fs').promises; 

dotenv.config();

// Conexión a PostgreSQL
const pool = new Pool({
  user: process.env.POSTGRE_USERNAME,
  host: process.env.HOST,
  database: process.env.POSTGRE_DB,
  password: process.env.POSTGRE_PASSWORD,
  port: process.env.POSTGRE_PORT ? Number(process.env.POSTGRE_PORT) : 5432,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

// CRÍTICO (ver informe "el proceso termina solo"): node-postgres emite
// 'error' en el propio Pool cuando un cliente IDLE (uno que ya se devolvió
// al pool y no está atendiendo ningún request) pierde la conexión —por
// ejemplo, el motor de Postgres cierra conexiones ociosas por su cuenta, o
// hay un corte de red momentáneo. Un EventEmitter sin listener para 'error'
// TIRA esa excepción de forma completamente asíncrona, sin ningún request
// ni stack de aplicación alrededor — exactamente el patrón "sin error
// visible, el proceso simplemente termina" reportado. La documentación de
// pg es explícita: sin este listener, ese error puede tumbar el proceso
// entero aunque no haya ningún request en curso. Nunca se había agregado.
pool.on("error", (err) => {
  console.error("❌ [pg pool] Error en una conexión inactiva del pool:", err.message);
});

/* =========================
   DB Setup
   ========================= */

const createDBlegacy = async () => {
  const createTableEnviosSQL = `
    CREATE TABLE IF NOT EXISTS legacy.envios (
      numero_tracking TEXT,
      id_venta_ml TEXT,
      usuario_ml_id TEXT,
      fecha_venta TEXT,
      fecha_colecta TEXT,
      fecha_wyn_flex TEXT,
      metodo_envio TEXT,
      cod_cliente TEXT,
      razon_social TEXT,
      nombre_fantasia TEXT,
      nombre_destinatario TEXT,
      tel_destinatario TEXT,
      email_destinatario TEXT,
      comentario_destino TEXT,
      direccion TEXT,
      cp TEXT,
      localidad TEXT,
      provincia TEXT,
      latitud TEXT,
      longitud TEXT,
      estado TEXT,
      fecha_estado TEXT,
      quien_estado TEXT,
      costo_envio TEXT,
      cadete TEXT,
      fecha_asignacion TEXT,
      zonas TEXT,
      zonas_costos TEXT,
      observaciones TEXT,
      url_tracking TEXT,
      origen TEXT,
      total TEXT,
      zona TEXT,
      precio_cliente TEXT,
      precio_chofer TEXT,
      porcentaje_chofer TEXT,
      neto_chofer TEXT,
      ganancia TEXT,
      descuento TEXT,
      ganancia_real TEXT,
      lightdata_id BIGINT,
      last_synced_at TIMESTAMP,
      nombre_cuenta TEXT,
      estado_ml TEXT,
      lightdata_empresa_id TEXT,
      fecha_envio TEXT,
      ciudad TEXT,
      bultos TEXT,
      subestado_ml TEXT,
      turbo TEXT,
      total_cobranza TEXT
    );
  `;
  // Índice único parcial sobre lightdata_id: antes solo vivía en
  // server/migration (MIGRACIÓN v3), nunca en esta ruta de instalación
  // fresca — por eso una DB creada solo con createDBlegacy() (sin correr
  // runMigration() después) quedaba sin el índice que el UPSERT de
  // Lightdata (POST /v1/lightdata/sync y el poller nuevo) necesitan para
  // ON CONFLICT (lightdata_id). Se agrega acá también para que ambos
  // caminos de instalación terminen en el mismo estado.
  const createLightdataIdIndexSQL = `
    CREATE UNIQUE INDEX IF NOT EXISTS idx_legacy_envios_lightdata_id
      ON legacy.envios(lightdata_id)
      WHERE lightdata_id IS NOT NULL;
  `;
  // Igual que el índice de arriba: vivía solo en server/migration (MIGRACIÓN
  // feat/legacy-driver-link) y no en esta ruta de instalación fresca. cadete
  // se consulta constantemente por username (vínculo Driver Lynx <->
  // LightData, ver server/legacy/driverLink/) — sin este índice, cada
  // consulta es un full scan de legacy.envios.
  const createCadeteIndexSQL = `
    CREATE INDEX IF NOT EXISTS idx_legacy_envios_cadete_norm
      ON legacy.envios (lower(btrim(cadete)))
      WHERE cadete IS NOT NULL;
  `;
  const createTableUsersSQL = `
    CREATE TABLE IF NOT EXISTS legacy.users(
      username TEXT,
      password TEXT,
      rol TEXT
    );
  `;
  // NUEVO: devices y driver_status
  const createDevicesSQL = `
    CREATE TABLE IF NOT EXISTS legacy.devices (
      id SERIAL PRIMARY KEY,
      username TEXT,
      rol TEXT,
      expo_push_token TEXT,
      platform TEXT,
      vehicle_type TEXT,
      last_lat DOUBLE PRECISION,
      last_lng DOUBLE PRECISION,
      updated_at TIMESTAMP DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_devices_user ON legacy.devices((lower(username)));
  `;
  const createDriverStatusSQL = `
    CREATE TABLE IF NOT EXISTS legacy.driver_status (
      username TEXT PRIMARY KEY,
      available BOOLEAN DEFAULT FALSE,
      last_lat DOUBLE PRECISION,
      last_lng DOUBLE PRECISION,
      vehicle_type TEXT,
      updated_at TIMESTAMP DEFAULT NOW()
    );
  `;
  // legacy.envios_estado_historial (ver "LYNX -- Historial Operativo /
  // OperationalCloseResolver" + server/migration para el detalle completo
  // del razonamiento): hechos crudos de transición de
  // estado/estado_ml/fecha_estado, capturados por trigger -- nunca
  // interpretaciones. source distingue 'poller' (observación en vivo,
  // autoritativa) de 'historical_reconciliation' (vista después, nunca
  // evidencia de un cierre Same Day -- ver
  // enviosEstadoHistorial.repository.js). Debe quedar IDÉNTICA a la
  // versión de server/migration -- instalación fresca y DB existente
  // terminan en el mismo estado.
  const createEnviosEstadoHistorialSQL = `
    CREATE TABLE IF NOT EXISTS legacy.envios_estado_historial (
      id            BIGSERIAL PRIMARY KEY,
      lightdata_id  BIGINT NOT NULL,
      estado        TEXT,
      estado_ml     TEXT,
      origen        TEXT,
      fecha_estado  TEXT,
      observed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      source        TEXT NOT NULL DEFAULT 'poller'
                      CHECK (source IN ('poller', 'historical_reconciliation'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_envios_estado_historial_unique
      ON legacy.envios_estado_historial (
        lightdata_id,
        COALESCE(estado, ''),
        COALESCE(estado_ml, ''),
        COALESCE(fecha_estado, '')
      );

    CREATE INDEX IF NOT EXISTS idx_envios_estado_historial_lookup
      ON legacy.envios_estado_historial(lightdata_id, observed_at);

    -- Bug demostrado (ver "LYNX -- auditoria ON CONFLICT envios_estado_
    -- historial", 2026-10-07): una conexion del pool compartido
    -- (max:20, ver arriba) que alguna vez uso set_config('lynx.sync_
    -- source', <valor>, true) + COMMIT no vuelve a NULL -- current_
    -- setting(..., true) devuelve '' (string vacio) para el resto de la
    -- vida de esa conexion fisica. COALESCE('', 'poller') es '' (COALESCE
    -- solo sustituye NULL, nunca ''), asi que cualquier escritura
    -- posterior en legacy.envios que dispare el trigger SIN volver a
    -- llamar set_config (POST /envios/:tracking/accept, POST /envios/
    -- tradicional, POST /v1/utils/api/envios, POST /v1/utils/cargar-
    -- excel, el "viejo collector" POST /v1/lightdata/sync) intentaba
    -- insertar source='' y el CHECK la rechazaba (23514), abortando la
    -- transaccion completa del caller. NULLIF(..., '') normaliza '' a
    -- NULL ANTES del COALESCE: tanto "nunca seteado" (NULL) como
    -- "conexion envenenada" ('') caen al mismo default seguro 'poller'.
    -- Un valor NO vacio pero invalido sigue sin convertirse en 'poller'
    -- -- sigue rechazado por el mismo CHECK de siempre (ver tests).
    CREATE OR REPLACE FUNCTION legacy.fn_envios_estado_historial() RETURNS trigger AS $BODY$
    BEGIN
      IF TG_OP = 'UPDATE' AND NOT (
           NEW.estado IS DISTINCT FROM OLD.estado
        OR NEW.estado_ml IS DISTINCT FROM OLD.estado_ml
        OR NEW.fecha_estado IS DISTINCT FROM OLD.fecha_estado
      ) THEN
        RETURN NEW;
      END IF;

      INSERT INTO legacy.envios_estado_historial (lightdata_id, estado, estado_ml, origen, fecha_estado, source)
      VALUES (
        NEW.lightdata_id, NEW.estado, NEW.estado_ml, NEW.origen, NEW.fecha_estado,
        COALESCE(NULLIF(current_setting('lynx.sync_source', true), ''), 'poller')
      )
      ON CONFLICT (lightdata_id, COALESCE(estado, ''), COALESCE(estado_ml, ''), COALESCE(fecha_estado, ''))
      DO NOTHING;

      RETURN NEW;
    END;
    $BODY$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_envios_estado_historial ON legacy.envios;
    CREATE TRIGGER trg_envios_estado_historial
    AFTER INSERT OR UPDATE OF estado, estado_ml, fecha_estado ON legacy.envios
    FOR EACH ROW EXECUTE PROCEDURE legacy.fn_envios_estado_historial();

    -- Deliberadamente SIN trigger de limpieza al borrar — ver el mismo
    -- bloque en server/migration para el razonamiento completo (un DELETE
    -- de legacy.envios nunca debe poder borrar la historia operativa; no
    -- existe ningún flujo productivo real que borre por fila).
    DROP TRIGGER IF EXISTS trg_envios_estado_historial_cleanup ON legacy.envios;
    DROP FUNCTION IF EXISTS legacy.fn_envios_estado_historial_cleanup();
  `;
  const createLightdataSync = `
  CREATE TABLE IF NOT EXISTS legacy.lightdata_sync_runs (
  id             SERIAL PRIMARY KEY,
  started_at     TIMESTAMP NOT NULL DEFAULT NOW(),
  finished_at    TIMESTAMP,
  rows_received  INTEGER NOT NULL DEFAULT 0,
  rows_inserted  INTEGER NOT NULL DEFAULT 0,
  rows_updated   INTEGER NOT NULL DEFAULT 0,
  rows_unchanged INTEGER NOT NULL DEFAULT 0,
  rows_skipped   INTEGER NOT NULL DEFAULT 0,
  status         VARCHAR(20) NOT NULL DEFAULT 'running'
                   CHECK (status IN ('running', 'success', 'failed')),
  error          TEXT
  );
  `

  try {
    await pool.query(createTableEnviosSQL);
    await pool.query(createTableUsersSQL);
    await pool.query(createDevicesSQL);
    await pool.query(createDriverStatusSQL);
    await pool.query(createLightdataSync);
    await pool.query(createLightdataIdIndexSQL);
    await pool.query(createCadeteIndexSQL);
    await pool.query(createEnviosEstadoHistorialSQL);

    console.log("✔️ Tabla 'envios' creada.");
    console.log("✔️ Tabla 'users' creada.");
    console.log("✔️ Tabla 'devices' creada.");
    console.log("✔️ Tabla 'driver_status' creada.");

    // --------- Usuarios por defecto ---------
    const defaultUsers = [
      { username: 'admin', password: 'admin123', rol: 'admin' },
      { username: 'lithium', password: '1234', rol: 'seller' },
      { username: 'daniela ancona', password: '1234', rol: 'driver' },
    ];

    for (const u of defaultUsers) {
      const exists = await pool.query(
        'SELECT 1 FROM legacy.users WHERE username = $1',
        [u.username]
      );
      if (exists.rowCount === 0) {
        const hash = await bcrypt.hash(u.password, 10);
        await pool.query(
          'INSERT INTO legacy.users(username, password, rol) VALUES ($1, $2, $3)',
          [u.username, hash, u.rol]
        );
        console.log(`✅ Usuario creado: ${u.username} (${u.rol})`);
      }
    }
    // ----------------------------------------

  } catch (err) {
    console.error("❌ Error creando tabla:", err);
    throw err;
  }
};

const createDBcurrent = async () => {
  const client = await pool.connect();
  
  try {
    const sqlFilePath = path.join(__dirname, '../sql');
    const sqlScript = await fs.readFile(sqlFilePath, 'utf8');
    
    // Execute in a transaction
    await client.query('BEGIN');
    await client.query(sqlScript);
    await client.query('COMMIT');
    
    console.log("✅ Database tables created successfully");

  } catch (err) {
    await client.query('ROLLBACK');
    console.error("❌ Error creando tabla:", err);
    throw err;
  } finally {
    client.release();
  }
}

const deleteDBcurrent = async () => {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    await client.query(`
      DO $$ DECLARE
      r RECORD;
      BEGIN
        FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') LOOP
          EXECUTE 'DROP TABLE IF EXISTS ' || quote_ident(r.tablename) || ' CASCADE';
        END LOOP;
      END $$;
      `);
    await client.query('COMMIT');
    
    console.log("✅ Database cleared successfully");

  }
  catch (err) {
    await client.query('ROLLBACK');
    console.error("❌ Error borrando tabla:", err);
    throw err;
  } finally {
    client.release();
  }
}

const deleteDBlegacy = async () => {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    await client.query(`
      DROP TABLE legacy.envios, legacy.driver_status, legacy.devices, legacy.users;
      `);
    await client.query('COMMIT');
    
    console.log("✅ Database cleared successfully");

  }
  catch (err) {
    await client.query('ROLLBACK');
    console.error("❌ Error borrando tabla:", err);
    throw err;
  } finally {
    client.release();
  }
}

// Ver informe "LYNX — Fase 1.2.9": la intención histórica de esta función
// siempre fue vaciar Legacy Deliveries para volver a importar desde
// Mercado Libre desde cero — legacy.driver_status/devices/users NO son
// envíos (son estado de tracking en vivo, tokens de push, y credenciales
// legacy respectivamente), y truncarlos nunca se recupera con una
// reimportación. Antes de este cambio se truncaban igual, por estar en el
// mismo TRUNCATE — confirmado que hoy las 3 tablas están vacías en
// producción (nunca se usaron en la práctica), así que angostar el alcance
// no cambia ningún comportamiento observable, solo cierra el riesgo.
const deleteLegacyData = async () => {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query(`
      TRUNCATE TABLE legacy.envios;
      `);
    await client.query('COMMIT');

    console.log("✅ Database cleared successfully");

  }
  catch (err) {
    await client.query('ROLLBACK');
    console.error("❌ Error borrando tabla:", err);
    throw err;
  } finally {
    client.release();
  }
}

const runMigration = async () => {
  const client = await pool.connect();
  
  try {
    const sqlFilePath = path.join(__dirname, '../migration');
    const sqlScript = await fs.readFile(sqlFilePath, 'utf8');
    
    // Execute in a transaction
    await client.query('BEGIN');
    await client.query(sqlScript);
    await client.query('COMMIT');
    
    console.log("✅ Database migrated successfully");

  } catch (err) {
    await client.query('ROLLBACK');
    console.error("❌ Error creando tabla:", err);
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, createDBlegacy, createDBcurrent, deleteDBcurrent, deleteDBlegacy, deleteLegacyData, runMigration };