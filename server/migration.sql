SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'users'
                    AND column_name = 'temp_password_expires_at') THEN
    ALTER TABLE public.users ADD COLUMN temp_password_expires_at TIMESTAMPTZ;
  END IF;
END $$;

COMMIT;

-- =====================================================================
-- control_tower_day_close: foto del cierre del día de la Torre de control
-- (legacy/controlTower/controlTower.dayClose.js). Una fila por día, sacada a
-- las 23:30 de Buenos Aires: los resúmenes tal como estaban y los envíos que
-- quedaron en camino, con su chofer. Sin esta tabla la Torre funciona igual
-- y solo no guarda la foto.
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.control_tower_day_close (
    day                DATE PRIMARY KEY,
    taken_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    summary            JSONB NOT NULL,
    collected_summary  JSONB,
    in_transit         JSONB NOT NULL DEFAULT '[]'::jsonb
);
-- Nombre de usuario único (11-nov-2026). El login busca por username: con dos
-- usuarios iguales entraba uno solo. Sin distinguir mayúsculas ni espacios en
-- los bordes, igual que el chequeo de current/users.js. Si todavía hay
-- repetidos, avisa y no lo crea (se resuelven a mano y el próximo deploy lo
-- crea). Para verlos:
--   SELECT lower(btrim(username)), array_agg(id ORDER BY id)
--     FROM public.users GROUP BY 1 HAVING count(*) > 1;
DO $$
BEGIN
  CREATE UNIQUE INDEX IF NOT EXISTS uq_users_username_lower
      ON public.users (lower(btrim(username)));
EXCEPTION WHEN unique_violation THEN
  RAISE NOTICE 'users: hay nombres de usuario repetidos, no se creó el índice único uq_users_username_lower';
END $$;

-- Asistente de ayuda de la app del chofer (fase 1, /v2/assistant): cada hilo
-- de preguntas en assistant_conversations y cada mensaje (pregunta del chofer
-- o respuesta del modelo) en assistant_messages, con los tokens y la latencia
-- para ver el costo. `error` marca una pregunta que no tuvo respuesta (no va
-- al historial). El índice parcial cuenta las preguntas del día (límite
-- diario). Idempotente y apto PG10. También en `sql`.
CREATE TABLE IF NOT EXISTS public.assistant_conversations (
    id          BIGSERIAL PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fase 0 de "LYNX — Master Plan: External API 2.0": cancelación de Delivery
-- por la propia Store vía External API (cancelService.js). opsService.js ya
-- tenía "api" agregado a su Set de SOURCES en memoria, pero el CHECK real
-- vive en la tabla (creado inline en el CREATE TABLE de `sql`, sin bloque DO
-- -- no hace falta uno para un DROP+ADD simple, el problema de PG10 es solo
-- con un CHECK escrito DENTRO de un ADD COLUMN). Mismo idioma ya usado para
-- route_offers_source_check. También en `sql`.
ALTER TABLE public.delivery_ops_events DROP CONSTRAINT IF EXISTS delivery_ops_events_source_check;
ALTER TABLE public.delivery_ops_events ADD CONSTRAINT delivery_ops_events_source_check
  CHECK (source IN ('scanner','driver_app','admin','system','api'));

-- Cierre de Fase 0: fingerprint del cuerpo semántico del alta externa, para
-- detectar una Idempotency-Key reusada con un pedido distinto (409, nunca
-- crea/modifica nada). Columna simple, nullable, sin CHECK -- no hace falta
-- bloque DO. También en `sql`.
ALTER TABLE public.deliveries ADD COLUMN IF NOT EXISTS idempotency_fingerprint VARCHAR(64);

-- Fase 0.5-B: contador de rate limiting por Store+bucket+ventana fija,
-- respaldado en Postgres (ver rateLimitService.js). También en `sql`.
CREATE TABLE IF NOT EXISTS public.external_api_rate_limit (
    store_id      BIGINT NOT NULL,
    bucket        VARCHAR(30) NOT NULL,
    window_start  TIMESTAMPTZ NOT NULL,
    count         INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (store_id, bucket, window_start)
);

-- Fase 0.5-D: auditoría acotada de generar/revocar el External Token de una
-- Store. También en `sql`.
CREATE TABLE IF NOT EXISTS public.store_external_token_audit (
    id          BIGSERIAL PRIMARY KEY,
    store_id    BIGINT NOT NULL,
    action      VARCHAR(20) NOT NULL,
    actor       VARCHAR(100),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fase 1.1 (Service Catalog): catálogo global de servicios + habilitación
-- por Store. dispatch_ready separa "existe en el catálogo" de "se puede
-- pedir hoy" -- solo STANDARD nace dispatch_ready=TRUE. También en `sql`.
CREATE TABLE IF NOT EXISTS public.delivery_services (
    id                SERIAL PRIMARY KEY,
    code              VARCHAR(30) UNIQUE NOT NULL,
    name              VARCHAR(100) NOT NULL,
    active            BOOLEAN NOT NULL DEFAULT TRUE,
    dispatch_ready    BOOLEAN NOT NULL DEFAULT FALSE,
    requires_promise  BOOLEAN NOT NULL DEFAULT FALSE,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.delivery_services (code, name, dispatch_ready, requires_promise) VALUES
    ('STANDARD',     'Envío estándar',       TRUE,  FALSE),
    ('TURBO',        'Turbo',                FALSE, TRUE),
    ('SAME_DAY',     'Same Day',             FALSE, TRUE),
    ('NEXT_DAY',     'Next Day',             FALSE, TRUE),
    ('PICKUP_POINT', 'Retiro en sucursal',   FALSE, TRUE)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.store_services (
    store_id    BIGINT NOT NULL REFERENCES public.store_data(id) ON DELETE CASCADE,
    service_id  INTEGER NOT NULL REFERENCES public.delivery_services(id),
    enabled     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (store_id, service_id)
);

-- Backfill idempotente (ON CONFLICT DO NOTHING): se re-corre en cada
-- deploy a propósito, para que una Store creada entre dos deploys también
-- quede con STANDARD habilitado -- a diferencia del backfill de
-- loaded_at (ver cabecera de este archivo), este SÍ es seguro de repetir.
INSERT INTO public.store_services (store_id, service_id, enabled)
SELECT sd.id, ds.id, TRUE
  FROM public.store_data sd
  CROSS JOIN public.delivery_services ds
 WHERE ds.code = 'STANDARD'
ON CONFLICT (store_id, service_id) DO NOTHING;

-- Fase 1.2 (Calendario operativo): feriados/días no operativos, global por
-- ahora pero con scope_type/scope_id desde el día uno (ver sql para el
-- razonamiento completo). También en `sql`.
CREATE TABLE IF NOT EXISTS public.operating_calendar_exceptions (
    id              SERIAL PRIMARY KEY,
    exception_date  DATE NOT NULL,
    scope_type      VARCHAR(20) NOT NULL DEFAULT 'global' CHECK (scope_type IN ('global','store','warehouse')),
    scope_id        BIGINT,
    is_operating    BOOLEAN NOT NULL DEFAULT FALSE,
    reason          VARCHAR(255),
    created_by      VARCHAR(255),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT operating_calendar_exceptions_scope_chk CHECK (
      (scope_type = 'global' AND scope_id IS NULL) OR (scope_type != 'global' AND scope_id IS NOT NULL)
    ),
    CONSTRAINT operating_calendar_exceptions_unique UNIQUE (exception_date, scope_type, scope_id)
);

-- Fase 1.3 (Promise Engine): promesa inmutable al crear el Delivery. También
-- en `sql`.
CREATE TABLE IF NOT EXISTS public.delivery_promises (
    delivery_id           BIGINT PRIMARY KEY REFERENCES public.deliveries(id) ON DELETE CASCADE,
    service_id            INTEGER NOT NULL REFERENCES public.delivery_services(id),
    promised_date         DATE,
    promised_window_from  TIME,
    promised_window_to    TIME,
    deadline_at           TIMESTAMPTZ,
    source                VARCHAR(20) NOT NULL DEFAULT 'lynx' CHECK (source IN ('lynx','ml')),
    computed_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    rule_snapshot         JSONB
);

-- Fase 2 (Delivery Options + Cotización): snapshot de la cotización
-- mostrada en POST /delivery-options, consumida atómicamente en
-- POST /deliveries (UPDATE ... WHERE consumed_at IS NULL ... RETURNING).
-- También en `sql`.
CREATE TABLE IF NOT EXISTS public.delivery_quotes (
    id                    VARCHAR(36) PRIMARY KEY,
    store_id              BIGINT NOT NULL REFERENCES public.store_data(id) ON DELETE CASCADE,
    service_id            INTEGER NOT NULL REFERENCES public.delivery_services(id),
    postal_code_norm      CHAR(4) NOT NULL,
    delivery_latitude     DOUBLE PRECISION,
    delivery_longitude    DOUBLE PRECISION,
    price                 NUMERIC(9,2) NOT NULL,
    currency              VARCHAR(10) NOT NULL DEFAULT 'ARS',
    tier                  VARCHAR(10),
    promised_date         DATE,
    promised_window_from  TIME,
    promised_window_to    TIME,
    deadline_at           TIMESTAMPTZ,
    rule_snapshot         JSONB,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at            TIMESTAMPTZ NOT NULL,
    consumed_at           TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_delivery_quotes_expires_at ON public.delivery_quotes (expires_at);

-- Fase 3 (Turbo por External API): respaldo a nivel de base contra dos
-- despachos vivos simultáneos para el mismo delivery_id -- dispatchTurbo()
-- ya lo chequea a nivel de aplicación, pero bajo concurrencia real eso
-- solo no alcanza.
--
-- CORREGIDO al integrar el MVP operativo: el índice único parcial original
-- bloqueaba un redespacho forzado legítimo de un Turbo con ruta anterior ya
-- COMPLETED (turbo_dispatches.status no llega a un valor terminal cuando la
-- ruta completa -- confirmado en closeTurboRoute y en completeGroup,
-- turboGroupService.js). Se reemplaza por un trigger que, igual que
-- liveDispatchOf() a nivel de aplicación, decide "vivo" con un JOIN contra
-- routes -- un índice parcial no puede hacer eso. Serializado con el mismo
-- patrón de advisory lock que ya usa mercadolibre.js. Mismo código/
-- constraint (23505 / idx_turbo_dispatches_delivery_live) que ya atrapan
-- safeDispatchWithPool/dispatchWithPool -- cero cambios de código ahí.
-- También en `sql`.
DROP INDEX IF EXISTS public.idx_turbo_dispatches_delivery_live;

CREATE OR REPLACE FUNCTION public.turbo_dispatches_enforce_single_live() RETURNS TRIGGER AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('turbo_dispatch_live:' || NEW.delivery_id::text));
  IF EXISTS (
    SELECT 1 FROM public.turbo_dispatches td
    JOIN public.routes r ON r.id = td.route_id
    WHERE td.delivery_id = NEW.delivery_id
      AND td.status <> 'CANCELLED'
      AND r.status NOT IN ('CANCELLED', 'COMPLETED')
  ) THEN
    RAISE EXCEPTION 'turbo_dispatches: ya existe un despacho vivo para delivery_id %', NEW.delivery_id
      USING ERRCODE = '23505', CONSTRAINT = 'idx_turbo_dispatches_delivery_live';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_turbo_dispatches_single_live ON public.turbo_dispatches;
CREATE TRIGGER trg_turbo_dispatches_single_live
  BEFORE INSERT ON public.turbo_dispatches
  FOR EACH ROW EXECUTE PROCEDURE public.turbo_dispatches_enforce_single_live();

CREATE INDEX IF NOT EXISTS assistant_conversations_user_idx ON public.assistant_conversations (user_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS public.assistant_messages (
    id                  BIGSERIAL PRIMARY KEY,
    conversation_id     BIGINT NOT NULL REFERENCES public.assistant_conversations(id) ON DELETE CASCADE,
    user_id             INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    role                VARCHAR(10) NOT NULL CHECK (role IN ('user','assistant')),
    content             TEXT NOT NULL,
    escalated           BOOLEAN NOT NULL DEFAULT FALSE,
    model               VARCHAR(60),
    stop_reason         VARCHAR(30),
    input_tokens        INTEGER,
    output_tokens       INTEGER,
    cache_read_tokens   INTEGER,
    cache_write_tokens  INTEGER,
    latency_ms          INTEGER,
    error               TEXT,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS assistant_messages_conversation_idx ON public.assistant_messages (conversation_id, id);
CREATE INDEX IF NOT EXISTS assistant_messages_user_day_idx ON public.assistant_messages (user_id, created_at) WHERE role = 'user';

-- Material del asistente editable desde el panel (Sistema › Asistente, solo el
-- Administrador Total): cada versión guarda la lista completa de documentos en
-- JSONB ([{title, body, enabled}]). A lo sumo un borrador y una publicada; al
-- publicar, la anterior queda archivada para poder restaurarla. Sin ninguna
-- publicada, el asistente usa los archivos de server/current/assistant/material.
-- Las reglas del asistente no van acá: siguen en el código. Idempotente, PG10.
CREATE TABLE IF NOT EXISTS public.assistant_material_versions (
    id              BIGSERIAL PRIMARY KEY,
    status          VARCHAR(10) NOT NULL CHECK (status IN ('draft','published','archived')),
    documents       JSONB NOT NULL,
    note            TEXT,
    updated_by      VARCHAR(120),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_by    VARCHAR(120),
    published_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Asistente para usuarios internos (23-nov-2026): cada material es de un
-- público, «chofer» (la app del chofer) o «interno» (panel y app del picker).
-- A lo sumo un borrador y una publicada POR PÚBLICO: el índice viejo (uno solo
-- por estado) se reemplaza. Las charlas también llevan su público. Los ajustes
-- del asistente (a quién deriva el de internos) van en assistant_settings.
ALTER TABLE public.assistant_material_versions ADD COLUMN IF NOT EXISTS audience VARCHAR(10) NOT NULL DEFAULT 'chofer';
DO $$
BEGIN
  ALTER TABLE public.assistant_material_versions
    ADD CONSTRAINT assistant_material_versions_audience_check CHECK (audience IN ('chofer','interno'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DROP INDEX IF EXISTS public.assistant_material_versions_one_live;
CREATE UNIQUE INDEX IF NOT EXISTS assistant_material_versions_one_live_audience
    ON public.assistant_material_versions (audience, status) WHERE status <> 'archived';
ALTER TABLE public.assistant_conversations ADD COLUMN IF NOT EXISTS audience VARCHAR(10) NOT NULL DEFAULT 'chofer';
CREATE TABLE IF NOT EXISTS public.assistant_settings (
    key         VARCHAR(60) PRIMARY KEY,
    value       JSONB NOT NULL,
    updated_by  VARCHAR(120),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ------------------------------------------------------------
-- feat/lynxpack-real · Remitente = la tienda (fix/b2-remitente)
-- ------------------------------------------------------------
-- lynxpack_senders: el último remitente que se usó para cada tienda, para no
-- tipearlo en cada orden. La ficha de la tienda trae la dirección en un solo
-- texto, y Correo y Andreani la piden separada (calle, altura, localidad).
CREATE TABLE IF NOT EXISTS public.lynxpack_senders (
    store_id    INTEGER PRIMARY KEY REFERENCES public.store_data(id) ON DELETE CASCADE,
    sender      JSONB NOT NULL,
    updated_by  INTEGER REFERENCES public.users(id) ON DELETE SET NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- De qué tienda es cada orden. NULL = despacho propio de Lynx (o una orden
-- anterior a este cambio, que salió con el remitente propio). La FK va
-- aparte: en PG10 (prod), un REFERENCES dentro del ADD COLUMN IF NOT EXISTS
-- se vuelve a crear en cada corrida (_fkey1, _fkey2…).
ALTER TABLE public.lynxpack_orders ADD COLUMN IF NOT EXISTS store_id INTEGER;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.lynxpack_orders'::regclass AND contype = 'f'
                    AND conname ~ '^lynxpack_orders_store_id_fkey[0-9]*$') THEN
    ALTER TABLE public.lynxpack_orders ADD CONSTRAINT lynxpack_orders_store_id_fkey
      FOREIGN KEY (store_id) REFERENCES public.store_data(id) ON DELETE SET NULL;
  END IF;
END $$;

-- Observación del chofer en una parada (PUT /v2/routes/:id/stops/:stopId/notes):
-- suya, aparte de route_stops.notes, que también escribe el sistema («escaneado
-- por el chofer», «cerrada al finalizar…»). Quién y cuándo la guardó. Columnas
-- solas, sin restricciones. Idempotente y apto PG10. También en `sql`.
ALTER TABLE public.route_stops ADD COLUMN IF NOT EXISTS driver_notes    TEXT;
ALTER TABLE public.route_stops ADD COLUMN IF NOT EXISTS driver_notes_at TIMESTAMPTZ;
ALTER TABLE public.route_stops ADD COLUMN IF NOT EXISTS driver_notes_by TEXT;

-- Logística inversa (B2): coordinación pide que el chofer traiga algo de
-- vuelta (CAMBIO · RECUPERO · VA_Y_VUELVE · OTRO) con una observación.
-- Es una SOLICITUD: no es custodia (el Baúl cuenta lo que el chofer declara al
-- entregar, route_stop_deliveries.closure, y lo recibe el picker como ITEM).
-- reverse_by / reverse_at = la última modificación; cada cambio queda en
-- delivery_reverse_log (solo INSERT: un cambio posterior no borra el anterior).
-- route_stop_deliveries.closure suma OTRO (el chofer declara «otra cosa»).
-- Aditiva, idempotente y apta PG10. También en `sql`.
ALTER TABLE public.deliveries ADD COLUMN IF NOT EXISTS reverse_kind VARCHAR(12);
ALTER TABLE public.deliveries ADD COLUMN IF NOT EXISTS reverse_note TEXT;
ALTER TABLE public.deliveries ADD COLUMN IF NOT EXISTS reverse_by   VARCHAR(255);
ALTER TABLE public.deliveries ADD COLUMN IF NOT EXISTS reverse_at   TIMESTAMPTZ;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'deliveries_reverse_kind_chk') THEN
    ALTER TABLE public.deliveries ADD CONSTRAINT deliveries_reverse_kind_chk
      CHECK (reverse_kind IS NULL OR reverse_kind IN ('CAMBIO','RECUPERO','VA_Y_VUELVE','OTRO'));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'route_stop_deliveries_baul_chk'
              AND pg_get_constraintdef(oid) NOT LIKE '%OTRO%') THEN
    ALTER TABLE public.route_stop_deliveries DROP CONSTRAINT route_stop_deliveries_baul_chk;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'route_stop_deliveries_baul_chk') THEN
    ALTER TABLE public.route_stop_deliveries ADD CONSTRAINT route_stop_deliveries_baul_chk CHECK (
      (payment_method IS NULL OR payment_method IN ('CASH','TRANSFER'))
      AND (collected_amount IS NULL OR collected_amount >= 0)
      AND (closure IS NULL OR closure IN ('REENTREGA','DEVOLUCION','CANCELACION','CAMBIO','RECUPERO','VA_Y_VUELVE','OTRO')));
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS public.delivery_reverse_log (
    id          BIGSERIAL PRIMARY KEY,
    delivery_id BIGINT NOT NULL REFERENCES public.deliveries(id),
    prev_kind   VARCHAR(12),
    prev_note   TEXT,
    kind        VARCHAR(12),
    note        TEXT,
    actor       VARCHAR(255) NOT NULL,
    at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_delivery_reverse_log_delivery ON public.delivery_reverse_log (delivery_id, id);

-- Fase 4 de "LYNX — Master Plan: External API 2.0" (SAME_DAY / NEXT_DAY):
-- cobertura y precio son decisión de cada Store, no global -- Lynx tiene que
-- servir a varias logísticas con reglas comerciales distintas. Se agregan a
-- store_services (ya es la tabla "qué servicio tiene esta Store"), nunca una
-- tabla nueva ni una segunda fuente de verdad de habilitación.
--   eligible_tiers  NULL = sin restricción (cualquier tier con tarifa
--     cargada es elegible -- es el comportamiento de STANDARD hoy, intacto).
--     Un array no-NULL es la lista de tiers que esta Store sirve con este
--     servicio (p.ej. SAME_DAY = {CABA,GBA1} para una Store, {CABA} para otra).
--   price_multiplier  NULL = sin tarifa configurada para este servicio en
--     esta Store (no elegible -- nunca se inventa un precio por default).
--     Un valor aplica sobre el precio YA resuelto por tier (price_caba/gba1/
--     gba2/gba3 de tariffs, sin tocar esas columnas ni afectar STANDARD/
--     TURBO, que nunca leen esta columna). Deja lugar para una tarifa
--     específica por servicio y zona más adelante sin otra migración.
-- También en `sql`.
ALTER TABLE public.store_services ADD COLUMN IF NOT EXISTS eligible_tiers   TEXT[];
ALTER TABLE public.store_services ADD COLUMN IF NOT EXISTS price_multiplier NUMERIC(6,3);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.store_services'::regclass AND contype = 'c'
                    AND conname ~ '^store_services_eligible_tiers_chk[0-9]*$') THEN
    ALTER TABLE public.store_services ADD CONSTRAINT store_services_eligible_tiers_chk
      CHECK (eligible_tiers IS NULL OR eligible_tiers <@ ARRAY['CABA','GBA1','GBA2','GBA3']::text[]);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.store_services'::regclass AND contype = 'c'
                    AND conname ~ '^store_services_price_multiplier_chk[0-9]*$') THEN
    ALTER TABLE public.store_services ADD CONSTRAINT store_services_price_multiplier_chk
      CHECK (price_multiplier IS NULL OR price_multiplier > 0);
  END IF;
END $$;

-- Ventana de ENTREGA comprometida, por Store y por servicio -- separada a
-- propósito de store_cutoffs (eso es el corte de ACEPTACIÓN/retiro, lo
-- resuelve routeService; esta tabla nunca se lee desde ahí) y de
-- turbo_delivery_windows (esa es la ventana de COMPRA de Turbo, global, un
-- dominio con motor de despacho propio; esta tabla no participa de ningún
-- despacho). weekday es el día de la fecha PROMETIDA de entrega (no el de
-- la compra): permite que, por ejemplo, un lunes prometa hasta las 20:00 y
-- un sábado hasta las 13:00, por Store y por servicio. Sin fila activa para
-- ese día = sin compromiso de entrega calculable ese día (el Promise Engine
-- nunca inventa un horario). window_from es solo informativo (desde cuándo
-- se puede esperar la entrega); deliver_by es el compromiso real. También
-- en `sql`.
CREATE TABLE IF NOT EXISTS public.delivery_commitment_windows (
    id          BIGSERIAL PRIMARY KEY,
    store_id    BIGINT NOT NULL REFERENCES public.store_data(id) ON DELETE CASCADE,
    service_id  INTEGER NOT NULL REFERENCES public.delivery_services(id),
    weekday     SMALLINT NOT NULL CHECK (weekday BETWEEN 0 AND 6),
    window_from TIME,
    deliver_by  TIME NOT NULL,
    active      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT delivery_commitment_windows_order_chk CHECK (window_from IS NULL OR deliver_by > window_from),
    CONSTRAINT delivery_commitment_windows_unique UNIQUE (store_id, service_id, weekday)
);
CREATE INDEX IF NOT EXISTS idx_delivery_commitment_windows_lookup
  ON public.delivery_commitment_windows (store_id, service_id, weekday) WHERE active;

-- Fase 5 de "LYNX — Master Plan: External API 2.0" (Webhooks salientes):
-- captura confiable de cambios de public_status + entrega a integradores,
-- sin acoplar ninguna operación del backend a la disponibilidad de un
-- destino externo (nunca un callback HTTP dentro de una transacción
-- operativa). Diseño en tres tablas, mismo patrón ya usado por
-- `delivery_label_qr` (pendiente + job que lo procesa, nunca el callback
-- fire-and-forget de utils/outbox.js, que SÍ puede perderse si el proceso
-- cae entre el COMMIT y el flush):
--
-- 1. delivery_webhook_pending -- marca liviana ("recalculá el public_status
--    de este Delivery"), escrita DENTRO de la misma transacción que CUALQUIER
--    escritura que pueda cambiarlo (opsService.transition/reconcileFromProvider,
--    marcar etiqueta impresa, el poller de Mercado Libre, LightData). Nunca
--    computa el public_status en el momento -- en al menos un camino real
--    (recordOutcome: la transición a NOT_DELIVERED ocurre ANTES de escribir
--    route_stop_deliveries.outcome, misma transacción) calcularlo ahí mismo
--    leería evidencia de intento todavía no escrita. Un job aparte lo relee
--    después, ya con todo confirmado.
-- 2. webhook_events -- el hecho real ("este Delivery pasó a public_status X"),
--    escrito por ese job SOLO si de verdad cambió respecto a
--    delivery_status.last_notified_public_status (nunca duplicado: COLLECTED
--    -> ARRIVED_WAREHOUSE no genera un evento nuevo, ambos son PICKED_UP).
-- 3. webhook_deliveries -- un envío pendiente por cada (evento × suscripción
--    activa que lo pidió), con su propio reintento/backoff -- así un
--    integrador caído no bloquea ni afecta a otro.
--
-- Identidad del integrador (decisión confirmada con el usuario, 10-nov):
-- por account_id, NUNCA por method='external' ni por store_id solo -- una
-- Store puede tener varios integradores usando External API con cuentas
-- distintas (account_data/store_has_accounts, ya existente desde Fase 0).
-- Reutiliza ese modelo tal cual, sin crear un segundo sistema de identidad.
-- También en `sql`.
ALTER TABLE public.delivery_status ADD COLUMN IF NOT EXISTS last_notified_public_status VARCHAR(20);

CREATE TABLE IF NOT EXISTS public.delivery_webhook_pending (
    delivery_id BIGINT PRIMARY KEY REFERENCES public.deliveries(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.store_webhook_subscriptions (
    id          BIGSERIAL PRIMARY KEY,
    account_id  BIGINT NOT NULL REFERENCES public.account_data(id) ON DELETE CASCADE,
    url         TEXT NOT NULL,
    secret      TEXT NOT NULL,
    events      TEXT[] NOT NULL,
    active      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT store_webhook_subscriptions_events_chk CHECK (
      events <@ ARRAY['delivery.created','delivery.status_changed','delivery.delivered',
                       'delivery.failed_attempt','delivery.cancelled']::text[]
      AND array_length(events, 1) > 0
    )
);
CREATE INDEX IF NOT EXISTS idx_store_webhook_subscriptions_account
  ON public.store_webhook_subscriptions (account_id) WHERE active;

CREATE TABLE IF NOT EXISTS public.webhook_events (
    id                 BIGSERIAL PRIMARY KEY,
    delivery_id        BIGINT NOT NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
    account_id         BIGINT REFERENCES public.account_data(id) ON DELETE SET NULL,
    event_type         VARCHAR(30) NOT NULL,
    public_status      VARCHAR(20) NOT NULL,
    previous_public_status VARCHAR(20),
    payload            JSONB NOT NULL,
    occurred_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_webhook_events_delivery ON public.webhook_events (delivery_id, id);

CREATE TABLE IF NOT EXISTS public.webhook_deliveries (
    id               BIGSERIAL PRIMARY KEY,
    event_id         BIGINT NOT NULL REFERENCES public.webhook_events(id) ON DELETE CASCADE,
    subscription_id  BIGINT NOT NULL REFERENCES public.store_webhook_subscriptions(id) ON DELETE CASCADE,
    status           VARCHAR(10) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DELIVERED','FAILED','DEAD')),
    attempts         INTEGER NOT NULL DEFAULT 0,
    next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_attempt_at  TIMESTAMPTZ,
    last_status_code INTEGER,
    last_error       TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT webhook_deliveries_event_subscription_uniq UNIQUE (event_id, subscription_id)
);
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
  ON public.webhook_deliveries (next_attempt_at) WHERE status = 'PENDING';

-- Fase 6 de "LYNX — Master Plan: External API 2.0" (Tracking público):
-- identidad de seguimiento opaca para un Delivery, separada de `lynx_code`
-- a propósito -- `lynx_code` es secuencial (lynx_code_seq, ver auditoría),
-- nunca sirve como credencial de acceso. El token vive en su propia tabla
-- (no una columna en `deliveries`) porque necesitamos historial real de
-- revocación/regeneración: una columna pisaría el valor anterior sin dejar
-- rastro. Se guarda el valor CRUDO (no un hash) -- a diferencia de un
-- secret verificado por quien ya lo tiene (whsec_ de Fase 5) o una
-- contraseña, este token tiene que poder volvérselo a DEVOLVER en cada
-- GET subsiguiente ("se devuelve el mismo enlace", nunca uno nuevo por
-- consulta) -- un hash de una sola vía lo impediría por diseño. Mismo
-- tratamiento operativo que cualquier otro secreto de este proyecto
-- (nunca en logs, acceso restringido a nivel DB).
CREATE TABLE IF NOT EXISTS public.delivery_tracking_tokens (
    id          BIGSERIAL PRIMARY KEY,
    delivery_id BIGINT NOT NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
    token       TEXT NOT NULL UNIQUE,
    active      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at  TIMESTAMPTZ
);
-- Un solo token activo por Delivery a la vez -- regenerar revoca el
-- anterior (UPDATE active=false) y recién ahí inserta el nuevo, nunca dos
-- activos en simultáneo. Also protege la carrera de `ensureTrackingToken`
-- en dos requests concurrentes para el mismo Delivery (ON CONFLICT sobre
-- este mismo índice parcial).
CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_tracking_tokens_one_active
  ON public.delivery_tracking_tokens (delivery_id) WHERE active;

-- Rate limiting del endpoint público -- separado de external_api_rate_limit
-- (Fase 0.5-B) porque esa tabla clavea por store_id (BIGINT, resuelto desde
-- un Store Token); el endpoint público no tiene Store Token, así que la
-- clave acá es un hash de la IP del cliente (nunca la IP cruda, misma
-- lógica de "protección de logs" que el resto del diseño de Fase 6). Mismo
-- patrón de ventana fija que la tabla de Fase 0.5-B, solo que con otra
-- clave -- no hacía falta tocar esa tabla ni su código.
CREATE TABLE IF NOT EXISTS public.public_tracking_rate_limit (
    client_key    TEXT NOT NULL,
    window_start  TIMESTAMPTZ NOT NULL,
    count         INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (client_key, window_start)
);

-- Fase 7.1 (corrección P0 -- integridad de eventos públicos): el recompute
-- de Fase 5 solo miraba el estado ACTUAL del Delivery, nunca su historia --
-- varias transiciones reales entre dos corridas del job colapsaban en UN
-- evento, mal etiquetado. La corrección recorre `delivery_ops_events`
-- (ya tiene fidelidad completa, confirmado: cada fila a NOT_DELIVERED trae
-- el route_stop_id exacto cuyo outcome se escribe en la MISMA transacción,
-- así que "attempted" se puede reconstruir por evento, no solo en vivo) y
-- emite un evento por cada cambio real de public_status en esa secuencia,
-- no solo el último. Este marcador dice hasta dónde ya se recorrió.
ALTER TABLE public.delivery_status ADD COLUMN IF NOT EXISTS last_processed_ops_event_id BIGINT;

-- Backfill único: un Delivery que YA tiene last_notified_public_status (fue
-- procesado alguna vez bajo el diseño anterior, de un solo vistazo) arranca
-- su primer recorrido histórico DESDE AHORA, nunca desde el principio --
-- si no, reemitiría como "nuevas" las transiciones que el diseño anterior
-- ya se había saltado, mezclando historia vieja con el esquema nuevo. En
-- producción esto no afecta a nadie real: el job de recálculo nunca corrió
-- (WEBHOOKS_JOB_ENABLED siempre en false hasta ahora), así que no hay
-- ningún Delivery con last_notified_public_status seteado todavía.
UPDATE public.delivery_status ds
   SET last_processed_ops_event_id = (
     SELECT MAX(e.id) FROM public.delivery_ops_events e WHERE e.delivery_id = ds.delivery_id
   )
 WHERE ds.last_notified_public_status IS NOT NULL
   AND ds.last_processed_ops_event_id IS NULL;

-- Fase 7.2 de "LYNX — Master Plan: External API 2.0" (hardening de Store
-- Tokens): `external_token` guardaba el JWT bearer completo en texto
-- plano, sin vencimiento -- filtrar la columna alcanzaba para impersonar
-- la Store indefinidamente (riesgo confirmado en la certificación de Fase
-- 7). Esta columna guarda solo el VERIFICADOR (SHA-256 hex del token,
-- nunca el token en sí) -- el servidor compara el hash de lo que llega
-- contra esto, nunca compara el texto plano de nuevo.
--
-- Convive con `external_token` durante la transición (Etapa B/C del
-- diseño): verifyStoreToken prueba PRIMERO el hash; si una Store todavía
-- no tiene uno (no migrada), cae al texto plano legacy -- y si coincide,
-- backfillea el hash en ese mismo momento (ver auth/middleware.js), sin
-- necesidad de que corra un script aparte para que esa Store quede
-- migrada. Perfectto sigue autenticando con el MISMO token de siempre,
-- sin ningún cambio de su lado.
--
-- Único (cuando no es NULL): dos Stores nunca deberían compartir
-- verificador -- una colisión sería un bug real, no un caso válido.
ALTER TABLE public.store_data ADD COLUMN IF NOT EXISTS external_token_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_store_data_external_token_hash
  ON public.store_data (external_token_hash) WHERE external_token_hash IS NOT NULL;


-- ------------------------------------------------------------
-- feat/chat · Chat interno
-- ------------------------------------------------------------
-- Modelo decidido el 10-nov-2026 (Nico y Lean): nada de grupos ni canales
-- armados a mano. Cada charla tiene un tipo y el tipo dice quién participa:
--   driver  el chofer (subject_user_id) y el equipo interno; una por chofer
--   store   los sellers de la tienda (seller_has_stores) y el equipo interno;
--           una por tienda y tema (topic: 'general' hasta que haya subcanales)
--   direct  dos usuarios internos (chat_participants); direct_key = 'menor:mayor'
-- El equipo interno, quién manda difusiones y quién carga asignaciones los
-- elige el Administrador Total persona por persona (chat_roles). Vencimiento
-- por tipo de charla en chat_settings (365 días de fábrica): al vencer, el
-- mensaje se archiva (archived_at) y solo lo ve el Administrador Total.
-- coordinator_assignments y chat_presence se usan desde las fases 4 y 2.
-- Idempotente y apto PG10.
CREATE TABLE IF NOT EXISTS public.chat_conversations (
    id               SERIAL PRIMARY KEY,
    kind             VARCHAR(10) NOT NULL CHECK (kind IN ('driver','store','direct')),
    subject_user_id  INTEGER REFERENCES public.users(id) ON DELETE CASCADE,
    store_id         INTEGER REFERENCES public.store_data(id) ON DELETE CASCADE,
    topic            VARCHAR(40) NOT NULL DEFAULT 'general',
    direct_key       VARCHAR(40),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_message_at  TIMESTAMPTZ,
    CHECK ((kind = 'driver' AND subject_user_id IS NOT NULL AND store_id IS NULL AND direct_key IS NULL)
        OR (kind = 'store' AND store_id IS NOT NULL AND subject_user_id IS NULL AND direct_key IS NULL)
        OR (kind = 'direct' AND direct_key IS NOT NULL AND subject_user_id IS NULL AND store_id IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS chat_conversations_driver_uq ON public.chat_conversations (subject_user_id) WHERE kind = 'driver';
CREATE UNIQUE INDEX IF NOT EXISTS chat_conversations_store_uq ON public.chat_conversations (store_id, topic) WHERE kind = 'store';
CREATE UNIQUE INDEX IF NOT EXISTS chat_conversations_direct_uq ON public.chat_conversations (direct_key) WHERE kind = 'direct';
CREATE TABLE IF NOT EXISTS public.chat_participants (
    conversation_id  INTEGER NOT NULL REFERENCES public.chat_conversations(id) ON DELETE CASCADE,
    user_id          INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS chat_participants_user_idx ON public.chat_participants (user_id);
CREATE TABLE IF NOT EXISTS public.chat_messages (
    id               SERIAL PRIMARY KEY,
    conversation_id  INTEGER NOT NULL REFERENCES public.chat_conversations(id) ON DELETE CASCADE,
    author_user_id   INTEGER REFERENCES public.users(id) ON DELETE SET NULL,
    kind             VARCHAR(10) NOT NULL DEFAULT 'text' CHECK (kind IN ('text','handoff')),
    body             TEXT NOT NULL,
    meta             JSONB,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    archived_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS chat_messages_conversation_idx ON public.chat_messages (conversation_id, id);
CREATE INDEX IF NOT EXISTS chat_messages_live_idx ON public.chat_messages (created_at) WHERE archived_at IS NULL;
CREATE TABLE IF NOT EXISTS public.chat_reads (
    conversation_id       INTEGER NOT NULL REFERENCES public.chat_conversations(id) ON DELETE CASCADE,
    user_id               INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    last_read_message_id  INTEGER NOT NULL,
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (conversation_id, user_id)
);
CREATE TABLE IF NOT EXISTS public.chat_settings (
    key         VARCHAR(60) PRIMARY KEY,
    value       JSONB NOT NULL,
    updated_by  VARCHAR(120),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS public.chat_roles (
    user_id           INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    role              VARCHAR(20) NOT NULL CHECK (role IN ('team','broadcast','assign')),
    added_by_user_id  INTEGER REFERENCES public.users(id) ON DELETE SET NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, role)
);
CREATE TABLE IF NOT EXISTS public.coordinator_assignments (
    id                  SERIAL PRIMARY KEY,
    user_id             INTEGER NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    store_id            INTEGER REFERENCES public.store_data(id) ON DELETE CASCADE,
    zone_id             INTEGER REFERENCES public.zones(id) ON DELETE CASCADE,
    driver_id           INTEGER REFERENCES public.driver_data(id) ON DELETE CASCADE,
    created_by_user_id  INTEGER REFERENCES public.users(id) ON DELETE SET NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((store_id IS NOT NULL)::int + (zone_id IS NOT NULL)::int + (driver_id IS NOT NULL)::int = 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS coordinator_assignments_store_uq ON public.coordinator_assignments (user_id, store_id) WHERE store_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS coordinator_assignments_zone_uq ON public.coordinator_assignments (user_id, zone_id) WHERE zone_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS coordinator_assignments_driver_uq ON public.coordinator_assignments (user_id, driver_id) WHERE driver_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS public.chat_presence (
    user_id       INTEGER PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
    last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Fase 8 de "LYNX -- Master Plan: External API 2.0" (unificación comercial
-- confirmada por el usuario, 2026-11-16): SAME_DAY y NEXT_DAY dejan de ser
-- servicios seleccionables con tarifa propia -- quedan como resultado
-- automático de la promesa de STANDARD (ver promiseService.computePromise).
-- No se tocan sus filas en delivery_services/store_services (podrían tener
-- datos históricos de Fase 4) -- simplemente dejan de ofrecerse: ya tenían
-- dispatch_ready=FALSE desde el baseline, así que no se puede seleccionar
-- ninguna de las dos aunque una Store tuviera una fila vieja en
-- store_services, sin necesidad de ningún UPDATE.

-- Radio TURBO por Store (sección 2 del pedido): Lynx sigue siendo quien
-- autoriza el techo real (turbo_config.radius_km, global, el mismo que usa
-- el despacho real en turboDispatchService.js) -- esta columna es
-- exclusivamente una RESTRICCIÓN que una Store puede pedir por debajo de
-- ese techo (3km en vez de 8km, por ejemplo), nunca una forma de superarlo.
-- quoteService.priceForTurbo aplica siempre min(turbo_radius_km, techo
-- global) -- ver el código para la razón completa (si se permitiera
-- superar el techo global, External API podría prometer TURBO en un radio
-- que el despacho real después rechaza por OUT_OF_RADIUS).
ALTER TABLE public.store_services ADD COLUMN IF NOT EXISTS turbo_radius_km NUMERIC(6,2);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.store_services'::regclass AND contype = 'c'
                    AND conname ~ '^store_services_turbo_radius_km_chk[0-9]*$') THEN
    ALTER TABLE public.store_services ADD CONSTRAINT store_services_turbo_radius_km_chk
      CHECK (turbo_radius_km IS NULL OR turbo_radius_km > 0);
  END IF;
END $$;

-- TURBO pasa a "implementado y probado" en el catálogo (dispatch_ready) --
-- lo que NO habilita a ninguna Store por sí solo: store_services sigue sin
-- ninguna fila de TURBO habilitada hasta que un admin la cree a propósito
-- (mismo gate que ya exige resolveEnabledService/listServiceEligibilityForStore,
-- sin cambios). Antes de esta fase, TURBO no podía ofrecerse a NINGUNA
-- Store aunque alguien lo "habilitara" en store_services -- este UPDATE es
-- lo único que faltaba para que esa habilitación explícita, cuando exista,
-- funcione de verdad.
UPDATE public.delivery_services SET dispatch_ready = TRUE, updated_at = NOW()
 WHERE code = 'TURBO' AND dispatch_ready = FALSE;

-- ------------------------------------------------------------
-- External API 2.0 -- modelo Account (identidad de autenticación y
-- autorización, aprobado por el usuario 2026-11-17). La Account pasa a
-- ser la identidad del integrador; la Store sigue siendo la unidad
-- logística física (tarifa, radio/origen TURBO, store_cutoffs) -- nada de
-- esto toca esas columnas/tablas, ni routeService.js, ni Colectas/Envíos.
-- El mecanismo anterior (Store Token) se mantiene en paralelo, sin
-- cambios y sin ampliar sus permisos (ver auth/middleware.js). También
-- en `sql`.
-- ------------------------------------------------------------

ALTER TABLE public.account_data ADD COLUMN IF NOT EXISTS external_token_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_account_data_external_token_hash
  ON public.account_data (external_token_hash) WHERE external_token_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.account_cutoffs (
    id          SERIAL PRIMARY KEY,
    account_id  BIGINT NOT NULL REFERENCES public.account_data(id) ON DELETE CASCADE,
    weekday     SMALLINT NOT NULL CHECK (weekday BETWEEN 0 AND 6),
    window_seq  SMALLINT NOT NULL DEFAULT 1 CHECK (window_seq > 0),
    cutoff_time TIME NOT NULL,
    active      BOOLEAN NOT NULL DEFAULT TRUE,
    CONSTRAINT account_cutoffs_account_day_window_key UNIQUE (account_id, weekday, window_seq)
);

ALTER TABLE public.delivery_quotes ADD COLUMN IF NOT EXISTS account_id BIGINT REFERENCES public.account_data(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS public.account_api_rate_limit (
    account_id    BIGINT NOT NULL,
    bucket        VARCHAR(30) NOT NULL,
    window_start  TIMESTAMPTZ NOT NULL,
    count         INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, bucket, window_start)
);

-- Fechas de una ronda fija que alguien eliminó a mano (DELETE /v2/routes/:id):
-- generateForDate las saltea para que el job no recree la colecta borrada.
CREATE TABLE IF NOT EXISTS public.route_template_skips (
    template_departure_id INTEGER NOT NULL REFERENCES public.route_template_departures(id) ON DELETE CASCADE,
    scheduled_date        DATE    NOT NULL,
    created_by            VARCHAR(255),
    created_at            TIMESTAMP NOT NULL DEFAULT NOW(),
    PRIMARY KEY (template_departure_id, scheduled_date)
);

-- Resultado del envío de cada aviso (NotifyUser): delivered = el proveedor lo
-- aceptó (o se despachó), delivery_error = por qué no (no_token, error del
-- proveedor). NULL = sin dato. Una fila del log no prueba que el aviso llegó.
ALTER TABLE public.notification_log
    ADD COLUMN IF NOT EXISTS delivered      BOOLEAN,
    ADD COLUMN IF NOT EXISTS delivery_error TEXT;
-- =====================================================================
-- Colectas en vivo · tres controles (declaración, conciliación, recepción)
-- Idempotente: corre en cada arranque (runMigration) sin efectos repetidos.
-- =====================================================================

-- Control 1 · Declaración: quién declaró y desde dónde. declared_by sigue
-- siendo el driver_id (Mobile, compatibilidad); una declaración desde Web la
-- hace un usuario de coordinación, que no es chofer.
ALTER TABLE public.route_stop_pickups
    ADD COLUMN IF NOT EXISTS declared_source      VARCHAR(10),
    ADD COLUMN IF NOT EXISTS declared_by_user_id  BIGINT;
ALTER TABLE public.route_stop_pickup_declarations
    ADD COLUMN IF NOT EXISTS source          VARCHAR(10),
    ADD COLUMN IF NOT EXISTS user_id         BIGINT,
    ADD COLUMN IF NOT EXISTS previous_count  INTEGER,
    ADD COLUMN IF NOT EXISTS motivo          TEXT;

-- Control 3 · Recepción física: estado del cierre de la parada. El conteo se
-- calcula siempre desde las atribuciones vigentes; el cierre congela lo
-- observado (también en el historial).
ALTER TABLE public.route_stop_pickups
    ADD COLUMN IF NOT EXISTS reception_status     VARCHAR(20) NOT NULL DEFAULT 'PENDIENTE',
    ADD COLUMN IF NOT EXISTS reception_count      INTEGER,
    ADD COLUMN IF NOT EXISTS reception_closed_at  TIMESTAMP,
    ADD COLUMN IF NOT EXISTS reception_closed_by  VARCHAR(255);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'route_stop_pickups_declared_source_chk') THEN
    ALTER TABLE public.route_stop_pickups ADD CONSTRAINT route_stop_pickups_declared_source_chk
      CHECK (declared_source IS NULL OR declared_source IN ('MOBILE', 'WEB'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'route_stop_pickups_declared_by_user_fkey') THEN
    ALTER TABLE public.route_stop_pickups ADD CONSTRAINT route_stop_pickups_declared_by_user_fkey
      FOREIGN KEY (declared_by_user_id) REFERENCES public.users(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'route_stop_pickup_declarations_source_chk') THEN
    ALTER TABLE public.route_stop_pickup_declarations ADD CONSTRAINT route_stop_pickup_declarations_source_chk
      CHECK (source IS NULL OR source IN ('MOBILE', 'WEB'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'route_stop_pickup_declarations_user_fkey') THEN
    ALTER TABLE public.route_stop_pickup_declarations ADD CONSTRAINT route_stop_pickup_declarations_user_fkey
      FOREIGN KEY (user_id) REFERENCES public.users(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'route_stop_pickups_reception_status_chk') THEN
    ALTER TABLE public.route_stop_pickups ADD CONSTRAINT route_stop_pickups_reception_status_chk
      CHECK (reception_status IN ('PENDIENTE', 'CORRECTA', 'DIFERENCIA'));
  END IF;
END $$;

-- Un paquete recibido en depósito, atribuido a UNA colecta con evidencia
-- explícita (nunca por coincidencia de cantidades):
--   ESCANEO_COLECTA  el picker lo escaneó con la colecta abierta (QR/selección)
--   ESCANEO_TIENDA   el chofer lo escaneó al retirarlo en esa parada
--   MANUAL           coordinación lo asignó, con motivo (queda en el historial)
-- La recepción en sí sigue siendo receiveService.receive (ARRIVED_WAREHOUSE /
-- SHELVED): esta tabla solo dice a qué colecta pertenece lo recibido.
-- Un paquete vigente en una sola colecta (índice único parcial).
CREATE TABLE IF NOT EXISTS public.route_stop_pickup_reception_items (
    id             BIGSERIAL PRIMARY KEY,
    route_stop_id  BIGINT NOT NULL REFERENCES public.route_stop_pickups(route_stop_id) ON DELETE CASCADE,
    delivery_id    BIGINT NOT NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
    evidence       VARCHAR(20) NOT NULL CHECK (evidence IN ('ESCANEO_COLECTA', 'ESCANEO_TIENDA', 'MANUAL')),
    warehouse_id   BIGINT REFERENCES public.warehouses(id),
    actor          VARCHAR(255) NOT NULL,
    note           TEXT,
    received_at    TIMESTAMP NOT NULL DEFAULT NOW(),
    voided_at      TIMESTAMP,
    voided_by      VARCHAR(255),
    void_reason    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rsp_reception_items_delivery_live
    ON public.route_stop_pickup_reception_items (delivery_id) WHERE voided_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_rsp_reception_items_stop_live
    ON public.route_stop_pickup_reception_items (route_stop_id) WHERE voided_at IS NULL;

-- Historial append-only de la recepción (por colecta; route_stop_id vacío
-- cuando el escaneo no corresponde a ninguna parada de esa colecta): cierres, reaperturas, atribuciones
-- manuales, desatribuciones y escaneos que no se pudieron atribuir (otra
-- tienda, ya atribuido a otra colecta, recepción cerrada).
CREATE TABLE IF NOT EXISTS public.route_stop_pickup_reception_history (
    id                         BIGSERIAL PRIMARY KEY,
    route_id                   BIGINT NOT NULL REFERENCES public.routes(id) ON DELETE CASCADE,
    route_stop_id              BIGINT REFERENCES public.route_stop_pickups(route_stop_id) ON DELETE CASCADE,
    decision                   VARCHAR(20) NOT NULL,
    delivery_id                BIGINT REFERENCES public.deliveries(id) ON DELETE SET NULL,
    declared_count_observado   INTEGER,
    conciliado_observado       INTEGER,
    recibido_observado         INTEGER,
    observacion                TEXT,
    actor                      VARCHAR(255) NOT NULL,
    created_at                 TIMESTAMP NOT NULL DEFAULT NOW(),
    CONSTRAINT route_stop_pickup_reception_history_decision_chk
      CHECK (decision IN ('CERRADA', 'REABIERTA', 'ATRIBUIDO_MANUAL', 'DESATRIBUIDO', 'RECHAZO_ESCANEO'))
);
CREATE INDEX IF NOT EXISTS idx_rsp_reception_history_stop
    ON public.route_stop_pickup_reception_history (route_stop_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rsp_reception_history_route
    ON public.route_stop_pickup_reception_history (route_id, created_at DESC);

-- =====================================================================
-- Fecha efectiva de colecta (Envíos: Sistema / Colecta / Asignación).
-- Aditiva e idempotente (PG10). Se llena hacia adelante desde
-- collectionService.recordCollection (sincronizador LightData al crear y al
-- vincular un envío existente de OAuth; escaneo del chofer de Lynx en la
-- tienda). Los envíos históricos NO se reconstruyen (sin backfill): quedan
-- con collected_at NULL y conservan sus estados. La conciliación de Colectas
-- cuenta por esta fecha (conciliacionService.currentTotalsByStore).
--   collected_at      hora local de Argentina (como el resto de los TIMESTAMP
--                     de delivery_status). La colecta física ocurre una vez:
--                     si llegan dos fuentes, queda la más temprana.
--   collected_source  quién informó la colecta: 'lightdata' | 'lynx_scan'
-- No reemplaza a ops_status (estado interno) ni a status_ml (proveedor).
-- =====================================================================
ALTER TABLE public.delivery_status ADD COLUMN IF NOT EXISTS collected_at TIMESTAMP;
ALTER TABLE public.delivery_status ADD COLUMN IF NOT EXISTS collected_source VARCHAR(20);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'delivery_status_collected_source_chk') THEN
    ALTER TABLE public.delivery_status ADD CONSTRAINT delivery_status_collected_source_chk
      CHECK (collected_source IS NULL OR collected_source IN ('lightdata', 'lynx_scan'));
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_delivery_status_collected_at
    ON public.delivery_status (collected_at) WHERE collected_at IS NOT NULL;

-- Roles y permisos (base). Un rol es un paquete de permisos; las claves de
-- permiso viven en el código (server/auth/permissions.js), no en una tabla.
-- Un usuario puede tener varios roles y sus permisos se suman a los que ya
-- tiene por admin_data. Las tres tablas arrancan vacías: crearlas no le
-- cambia el acceso a nadie.
CREATE TABLE IF NOT EXISTS public.access_roles (
    id          BIGSERIAL PRIMARY KEY,
    name        VARCHAR(80) NOT NULL,
    description TEXT,
    is_system   BOOLEAN NOT NULL DEFAULT FALSE,
    created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_access_roles_name
    ON public.access_roles (lower(name));

CREATE TABLE IF NOT EXISTS public.access_role_permissions (
    role_id     BIGINT NOT NULL REFERENCES public.access_roles(id) ON DELETE CASCADE,
    permission  VARCHAR(80) NOT NULL,
    PRIMARY KEY (role_id, permission)
);

CREATE TABLE IF NOT EXISTS public.access_user_roles (
    user_id     BIGINT NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    role_id     BIGINT NOT NULL REFERENCES public.access_roles(id) ON DELETE CASCADE,
    assigned_by BIGINT REFERENCES public.users(id) ON DELETE SET NULL,
    assigned_at TIMESTAMP NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, role_id)
);
CREATE INDEX IF NOT EXISTS idx_access_user_roles_role
    ON public.access_user_roles (role_id);

-- Clave temporal al restablecer (18-nov-2026). El reseteo ya no pone una clave
-- fija compartida: genera una al azar, distinta cada vez, que vence y que
-- solo sirve para definir la propia. Con valor en la columna, la clave vigente
-- es temporal. El trigger de token_version (server/sql) además la da por
-- definitiva ante cualquier otro cambio de contraseña.
-- Con DO y no con ADD COLUMN IF NOT EXISTS: ese ALTER toma el candado exclusivo
-- de users aunque la columna ya exista. Esta migración corre entera en cada
-- arranque, mientras los jobs ya trabajan: con el candado de notification_log
-- tomado más arriba y un job con users leída en su transacción, quedaban
-- trabados entre sí y nadie podía iniciar sesión (visto en lynxtest, 19-nov).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'users'
                    AND column_name = 'temp_password_expires_at') THEN
    ALTER TABLE public.users ADD COLUMN temp_password_expires_at TIMESTAMPTZ;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.users_bump_token_version() RETURNS trigger AS $$
BEGIN
  IF NEW.password IS DISTINCT FROM OLD.password
     OR NEW.rol IS DISTINCT FROM OLD.rol
     OR NEW.active IS DISTINCT FROM OLD.active THEN
    NEW.token_version := OLD.token_version + 1;
  END IF;
  -- Clave temporal: cualquier cambio de contraseña que no fije un vencimiento
  -- nuevo (o sea, todo menos el reseteo) la deja como definitiva.
  IF NEW.password IS DISTINCT FROM OLD.password
     AND NEW.temp_password_expires_at IS NOT DISTINCT FROM OLD.temp_password_expires_at THEN
    NEW.temp_password_expires_at := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Una sola ficha de administrador por persona (auditoría de permisos
-- 19-nov-2026, NUC-01): el servidor lee la ficha con LIMIT 1, y una segunda
-- ficha vacía podía esconder los accesos de alguien. Si este índice falla,
-- hay usuarios con dos fichas: resolverlo a mano antes (no hay en prod al
-- 19-nov-2026).
CREATE UNIQUE INDEX IF NOT EXISTS ux_admin_data_user_id ON public.admin_data (user_id);
ALTER TABLE public.delivery_status ADD COLUMN IF NOT EXISTS substatus_ml TEXT;

-- Chat interno · Responder mensajes (Hito 2.1, 24-nov-2026). Aditiva,
-- idempotente, sin backfill: una fila vieja queda con las dos columnas en
-- NULL (sin cita), se ve exactamente igual que hoy.
--   reply_to_message_id  el vínculo real entre los dos mensajes. La misma
--                        conversación la valida el código (chatService.js),
--                        no esta FK: Postgres no puede expresar "la fila
--                        referenciada tiene que tener mi mismo
--                        conversation_id" en un CHECK ni en la FK misma.
--   reply_preview        una FOTO del mensaje citado, tomada por el server en
--                        el momento de responder (nunca el contenido que
--                        mande el cliente). Antes de generarla, el server ya
--                        comprobó que quien responde PODÍA leer ese mensaje
--                        en ese momento (si estaba archivado, solo si es
--                        Administrador Total: chatAccess.isAdminTotal). Guarda
--                        author_id, author_name, kind, body (hasta 160
--                        caracteres) y archived_at_reply_time (histórico, NO
--                        el estado actual del original: por eso no se llama
--                        "archived" a secas).
--   Si el ORIGINAL se archiva después de haber sido citado, la cita NO se
--   borra ni se redacta sola (se probó y rompía algo real: un Administrador
--   Total perdía el acceso a una cita que puede crear y leer sin límite de
--   tiempo, igual que ya lee el original siempre en /v2/chat/admin/archive).
--   La barrera es en vivo, en chatService.shapeReplyTo, por quién LEE, no
--   por una limpieza periódica: no necesita ninguna pasada ni ventana de
--   espera, y no le quita a nadie un acceso que ya tenía.
ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS reply_to_message_id INTEGER
    REFERENCES public.chat_messages(id) ON DELETE SET NULL;
ALTER TABLE public.chat_messages
  ADD COLUMN IF NOT EXISTS reply_preview JSONB;
-- Defensivo: no hay hoy una consulta "todas las respuestas a X", pero si
-- hiciera falta no debería pedir otro ALTER.
CREATE INDEX IF NOT EXISTS chat_messages_reply_to_idx
  ON public.chat_messages (reply_to_message_id) WHERE reply_to_message_id IS NOT NULL;
-- =====================================================================
-- native_lightdata_links: vínculo entre un envío NATIVO (External API o
-- panel) y su gemelo de LightData, el envío que el sincronizador importa
-- cuando el paquete se colecta por LightData
-- (integrations/lightdata/nativeTwin.js). Uno a uno en las dos direcciones.
-- El gemelo no se toca: el nativo solo copia su estado. Sin esta tabla la
-- conciliación no corre y todo lo demás funciona igual.
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.native_lightdata_links (
    delivery_id       BIGINT PRIMARY KEY REFERENCES public.deliveries(id) ON DELETE CASCADE,
    twin_delivery_id  BIGINT NOT NULL UNIQUE REFERENCES public.deliveries(id) ON DELETE CASCADE,
    lightdata_id      BIGINT NOT NULL,
    match_rule        TEXT NOT NULL,
    linked_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    linked_by         TEXT NOT NULL DEFAULT 'lightdata',
    last_estado       TEXT,
    last_mirrored_at  TIMESTAMPTZ,
    unlinked_at       TIMESTAMPTZ,
    unlinked_by       TEXT,
    unlink_reason     TEXT,
    CONSTRAINT native_lightdata_links_not_self CHECK (delivery_id <> twin_delivery_id)
);
-- Desvincular a mano (Estado de envíos): el vínculo queda marcado y no se
-- borra, así el par no se vuelve a armar solo. Para bases que ya tenían la
-- tabla sin estas columnas.
ALTER TABLE public.native_lightdata_links ADD COLUMN IF NOT EXISTS unlinked_at   TIMESTAMPTZ;
ALTER TABLE public.native_lightdata_links ADD COLUMN IF NOT EXISTS unlinked_by   TEXT;
ALTER TABLE public.native_lightdata_links ADD COLUMN IF NOT EXISTS unlink_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_native_lightdata_links_lightdata_id
  ON public.native_lightdata_links (lightdata_id);

-- Auditoría de generar/revocar el token externo de una Account (como
-- store_external_token_audit para la tienda). Auditoría 28-nov-2026.
CREATE TABLE IF NOT EXISTS public.account_external_token_audit (
    id          BIGSERIAL PRIMARY KEY,
    account_id  BIGINT NOT NULL,
    action      VARCHAR(20) NOT NULL,
    actor       VARCHAR(100),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_account_external_token_audit_account
  ON public.account_external_token_audit (account_id, created_at);


-- API externa: fechas de retiro y de salida a reparto de los envíos que se
-- operan por LightData (vínculo en native_lightdata_links). Hasta ahora la
-- copia de estado solo cargaba completed_at, y la API devolvía pickup_at y
-- assigned_at en null aun con el envío entregado. Desde este cambio las
-- carga nativeTwin.js; esto completa los envíos anteriores. Solo llena lo
-- que está vacío: se puede volver a correr.
--   pickup_at   = fecha de colecta de LightData; si no es una fecha válida,
--                 el momento en que Lynx copió «colectado».
--   assigned_at = primer «En camino» de LightData; si no lo informó, el
--                 momento en que Lynx copió «en reparto».
DO $$
BEGIN
  UPDATE public.delivery_status ds
     SET pickup_at = COALESCE(
           CASE WHEN e.fecha_colecta ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:?[0-9]{2})$'
                THEN btrim(e.fecha_colecta)::timestamptz END,
           (SELECT min(ev.at) FROM public.delivery_ops_events ev
             WHERE ev.delivery_id = ds.delivery_id AND ev.to_status = 'COLLECTED'))
    FROM public.native_lightdata_links l
    LEFT JOIN legacy.envios e ON e.lightdata_id = l.lightdata_id
   WHERE l.delivery_id = ds.delivery_id AND l.unlinked_at IS NULL
     AND ds.pickup_at IS NULL
     AND ds.ops_status IN ('COLLECTED', 'OUT_FOR_DELIVERY', 'NOT_DELIVERED', 'DELIVERED');

  UPDATE public.delivery_status ds
     SET assigned_at = COALESCE(
           (SELECT btrim(h.fecha_estado)::timestamptz FROM legacy.envios_estado_historial h
             WHERE h.lightdata_id = l.lightdata_id AND lower(btrim(h.estado)) = 'en camino'
               AND h.fecha_estado ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:?[0-9]{2})$'
             ORDER BY h.id ASC LIMIT 1),
           (SELECT min(ev.at) FROM public.delivery_ops_events ev
             WHERE ev.delivery_id = ds.delivery_id AND ev.to_status = 'OUT_FOR_DELIVERY'))
    FROM public.native_lightdata_links l
   WHERE l.delivery_id = ds.delivery_id AND l.unlinked_at IS NULL
     AND ds.assigned_at IS NULL
     AND ds.ops_status IN ('OUT_FOR_DELIVERY', 'NOT_DELIVERED', 'DELIVERED');
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Fechas de envíos por LightData sin completar: %', SQLERRM;
END $$;

-- =====================================================================
-- planning_plans: el plan del planificador de cada día (current/planning).
-- Una fila por día: la respuesta del motor y las dos mediciones del
-- corrector (el plan y lo que pasó de verdad). Es una medición: nada de
-- la operación lee esta tabla. status: RUNNING, DONE, ERROR o EMPTY.
-- =====================================================================
CREATE TABLE IF NOT EXISTS public.planning_plans (
    plan_date    DATE PRIMARY KEY,
    status       TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING', 'DONE', 'ERROR', 'EMPTY')),
    error        TEXT,
    started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at  TIMESTAMPTZ,
    shipments    INTEGER,
    drivers      INTEGER,
    solution     JSONB,
    plan_eval    JSONB,
    real_eval    JSONB
);
