//imports
const express = require("express");
const cors = require("cors");
const { pool, /*createDBlegacy, createDBcurrent, deleteDBcurrent, deleteDBlegacy,*/ runMigration } = require("./config/database");
const dotenv = require("dotenv");
const {router:Mercadolibre} = require("./utils/mercadolibre")
const LegacyData = require("./legacy/data")
const LegacyDelivery = require("./legacy/delivery")
const LegacyDrivers = require("./legacy/drivers")
const LegacyUsers = require("./legacy/users")
const LegacyUtils = require("./legacy/utils")
const LegacyLightdata = require("./legacy/lightdata/lightdata.routes")
const { startLightdataJob, isPollerEnabled } = require("./legacy/lightdata/lightdataJob")
const LightdataCurrent = require("./integrations/lightdata")
const LegacyPerformance = require("./legacy/performance/performance.routes")
const ControlTower = require("./legacy/controlTower/controlTower.routes")
const LegacyEnviosList = require("./legacy/enviosList.routes")
const LegacyLiquidaciones = require("./legacy/liquidaciones/liquidaciones.routes")
const LegacyDriverLiquidaciones = require("./legacy/driverLiquidaciones/driverLiquidaciones.routes")
const { startDriverDailyFreezeJob } = require("./legacy/driverLiquidaciones/driverDailyFreezeJob")
const OperationalReports = require("./legacy/operationalReports/operationalReports.routes")
const CurrentUsers = require("./current/users")
const CurrentDrivers = require("./current/driver/drivers")
const CurrentSellers = require("./current/seller/sellers")
const CurrentAdmins = require("./current/admin")
const CurrentProviders = require("./current/provider")
const {router:Tariff} = require("./current/tariff")
const DriverDevices= require("./current/driver/devices")
const Routes = require("./current/routes/routes")
const Warehouse = require("./current/warehouse/warehouse")
const Warehouses = require("./current/warehouse/warehouses")
const DropoffTariff = require("./current/warehouse/dropoffTariff")
const Zones = require("./current/zones/zones")
const RouteSuggestions = require("./current/routes/driverSuggestions")
const OpsDay = require("./current/ops/day")
const RouteTemplates = require("./current/routes/templates")
const { startTemplateJob } = require("./current/routes/templateJob")
const { startRouteAutoCloseJob } = require("./current/routes/routeAutoCloseJob")
const { startPlanningJob } = require("./current/planning/planningJob")
const PlanningMotor = require("./current/planning/motorClient")
const { startRecomputeJob, startDeliveryJob } = require("./current/delivery/webhookJob")
const { startConfirmationPrepJob } = require("./current/routes/confirmationPrepJob")
const { NotifyUser } = require("./utils/notify")
const { pool: dbPool } = require("./config/database")
const StoreCutoffs = require("./current/routes/cutoffs")
const DriverLocations = require("./current/driver/locations")
const DriverHome = require("./current/driver/home")
const DriverAvailability = require("./current/driver/availability")
const Turbo = require("./current/turbo/turbo")
const Assistant = require("./current/assistant/assistant")
const AssistantAdmin = require("./current/assistant/assistantAdmin")
const ChatRoutes = require("./current/chat/chat")
const ChatAdminRoutes = require("./current/chat/chatAdmin")
const { startChatRetentionJob } = require("./current/chat/chatJob")
const { startTurboJob } = require("./current/turbo/turboJob")
const DriverClaim = require("./current/driver/claim")
const Offers = require("./current/routes/offers")
const { startOfferJob } = require("./current/routes/offerJob")
const { startLabelQrJob } = require("./current/delivery/labelQrJob")
const { startRetentionJob } = require("./current/driver/locationService")
const PushTokens = require("./current/driver/pushTokens")
const Stores= require("./current/seller/store")
const Accounts = require("./current/seller/account");
const Auth = require("./auth/auth");
const Utils = require("./current/utils");
const Tokens = require("./current/seller/tokens");
const Delivery = require("./current/delivery/delivery")
const DeliveryGeoCheck = require("./current/delivery/geoCheck")
const StoreExternal = require("./current/seller/external")
const WebhookSubscriptions = require("./current/delivery/webhookSubscriptions")
const PublicTracking = require("./current/delivery/publicTracking")
const Notifications = require('./current/notification')
const LynxPack = require("./current/lynxpack")
const Feedback = require("./current/feedback/feedback")
const LynxPackWebhooks = require("./current/lynxpack/webhooks")
const {startPoller} = require("./utils/poller")
const {verifyToken, verifyExternalIdentity} = require("./auth/middleware");
const { requestBreadcrumbMiddleware, appendToLog, installCrashHandlers } = require("./utils/crashLog");

dotenv.config();

//error handling
// Ver server/utils/crashLog.js: "el servidor se cae" nunca dejó un stack
// trace capturado (todo iba solo a la consola de una terminal). Ahora,
// además de loguear en consola como siempre, se persiste en
// server/logs/crash.log con qué requests estaban en vuelo en ese momento —
// la próxima vez que pase, va a quedar la excepción real, no una hipótesis.
installCrashHandlers();
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
  appendToLog("unhandledRejection", reason instanceof Error ? reason : new Error(String(reason)));
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  appendToLog("uncaughtException", err);
});
//config app
const app = express();
const port = process.env.PORT || 3000;

//middleware
// Origenes permitidos: configurables por CORS_ORIGINS (lista separada por
// comas). Sin la variable rige la lista historica de produccion.
const allowedOrigins = process.env.CORS_ORIGINS
  ? process.env.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean)
  : [
      'https://lynxlogistic.com',
      'https://wynflex.com',
      'https://api.wynflex.com',
      'https://api.wynflex.com.ar/auth/mercadolibre/callback',
      'http://localhost:8080',
	'http://32.197.148.77:8080',
	'http://2.25.202.39'
    ];
const corsOptions = {
  origin: function (origin, callback) {
    // Allow server-to-server requests (no origin header)
    if (!origin) return callback(null, true);

    if (allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  maxAge: 86400
};

app.use(cors(corsOptions));

// Explicitly handle preflight for all routes
app.options('/{*any}', cors(corsOptions));
// API externa: 100 KB como máximo, ANTES del parser global de 50mb (ver
// current/seller/externalBody.js).
app.use("/v2/store/external", require("./current/seller/externalBody").externalBodyParser());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.disable('x-powered-by');
app.use(requestBreadcrumbMiddleware);

//health check
const withTimeout = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms)),
  ]);

app.get('/ping', async (req, res) => {
  try {
    await withTimeout(pool.query('SELECT 1'), 3000);
    res.status(200).json({ ok: true, db: 'up' });
  } catch (err) {
    console.error('Health check DB:', err.message);
    res.status(503).json({ ok: false, db: 'down' });
  }
});

//rutas utiles
app.use("/auth/mercadolibre", Mercadolibre);
//rutas legacy
app.use("/v1/data",verifyToken,LegacyData)
// Envíos de legacy.envios del chofer y del vendedor por la sesión (reemplaza a
// /v1/data/driver|client para ellos; auditoría SEC-02).
app.use("/v2/legacy",verifyToken,LegacyData.me)
app.use("/v1/delivery",verifyToken,LegacyDelivery)
app.use("/v1/drivers",verifyToken,LegacyDrivers)
app.use("/v1/users",verifyToken,LegacyUsers)
app.use("/v1/utils", verifyToken,LegacyUtils)
// Sin verifyToken a nivel router: /sync usa su propio token de máquina
// (LIGHTDATA_SYNC_TOKEN) y /status usa verifyToken+ADMIN internamente.
app.use("/v1/lightdata", LegacyLightdata)
app.use("/v1/performance",verifyToken, LegacyPerformance)
app.use("/v1/control-tower", verifyToken, ControlTower)
app.use("/v1/envios-legacy",verifyToken, LegacyEnviosList)
app.use("/v1/liquidaciones",verifyToken, LegacyLiquidaciones)
app.use("/v1/liquidaciones",verifyToken, LegacyDriverLiquidaciones)
app.use("/v1/reports",verifyToken, OperationalReports)
//rutas nuevas
app.use("/v2/tariffs",verifyToken, Tariff)
app.use("/v2/users",verifyToken, CurrentUsers)
// Roles y su asignación a usuarios (Configuración → Roles).
app.use("/v2/access",verifyToken, require("./current/access/access"))
app.use("/v2/drivers",verifyToken, CurrentDrivers)
app.use("/v2/sellers",verifyToken, CurrentSellers)
app.use("/v2/admins",verifyToken, CurrentAdmins)
app.use("/v2/providers",verifyToken, CurrentProviders)
app.use("/v2/devices",verifyToken, DriverDevices)
app.use("/v2/routes",verifyToken, Routes)
app.use("/v2/route-templates",verifyToken, RouteTemplates({ pool: dbPool, notify: NotifyUser }))
app.use("/v2/warehouse",verifyToken, Warehouse)
app.use("/v2/baul",verifyToken, require("./current/baul/baul"))
app.use("/v2/integrations",verifyToken, require("./current/integrations/routes"))
app.use("/v2/integrations/lightdata",verifyToken, LightdataCurrent.router)
app.use("/v2/warehouses",verifyToken, Warehouses)
app.use("/v2/dropoff-tariff",verifyToken, DropoffTariff)
app.use("/v2/zones",verifyToken, Zones)
app.use("/v2/route-suggestions",verifyToken, RouteSuggestions)
app.use("/v2/ops",verifyToken, OpsDay)
app.use("/v2/store-cutoffs",verifyToken, StoreCutoffs)
// Planes guardados del planificador (solo lectura, solo Admin Total).
app.use("/v2/planning",verifyToken, require("./current/planning/planningRoutes"))
app.use("/v2/driver-locations",verifyToken, DriverLocations)
// Domicilio del chofer (capa del mapa e inicio/fin del recorrido).
app.use("/v2/driver-home",verifyToken, DriverHome)
app.use("/v2/turbo",verifyToken, Turbo)
// Asistente de ayuda (responde con los instructivos): el del chofer en la app y
// el de los usuarios internos en el panel. Primero lo del panel (material
// editable, permiso asistente.gestionar): el otro router atiende todo
// /v2/assistant y solo deja pasar a DRIVER y a los internos (ADMIN activos).
app.use("/v2/assistant/admin",verifyToken, AssistantAdmin)
app.use("/v2/assistant",verifyToken, Assistant)
// Chat interno (charlas fijas por chofer y tienda, y de a uno). Primero la
// configuración, después lo de chatear; los permisos se calculan en el servidor.
app.use("/v2/chat/admin",verifyToken, ChatAdminRoutes.createRouter({ pool: dbPool }))
app.use("/v2/chat",verifyToken, ChatRoutes.createRouter({ pool: dbPool, notify: NotifyUser }))
// Escanear = aceptar y retirar (paquete o QR de estantería) y las ofertas de
// cualquier recorrido, Turbo incluido.
app.use("/v2/driver",verifyToken, DriverClaim)
app.use("/v2/offers",verifyToken, Offers)
// Sin prefijo de versión a propósito: es la ruta que la app del chofer ya
// llama para el interruptor Turbo (POST /driver/availability/get|set).
app.use("/driver",verifyToken, DriverAvailability)
// Sin verifyToken: la baja del push tiene que andar aunque la sesión haya vencido (ver pushTokens.js).
app.use("/v2/push", PushTokens)
app.use("/v2/stores",verifyToken, Stores)
app.use("/v2/accounts",verifyToken, Accounts);
app.use("/v2/auth", Auth);
app.use("/v2/utils", Utils);
app.use("/v2/tokens",verifyToken, Tokens);
// Aviso de dirección antes del alta manual: router aparte, en su ruta exacta
// (montado en /v2/deliveries haría correr verifyToken dos veces en cada pedido).
app.use("/v2/deliveries/geo/check",verifyToken, DeliveryGeoCheck);
app.use("/v2/deliveries",verifyToken, Delivery);
app.use("/v2/store/external",verifyExternalIdentity, StoreExternal);
// Administración de suscripciones de webhooks (Fase 5) -- admin-only, el
// propio router gatea cada ruta con requireAdminPermit; nunca con Store
// Token (una Store no administra sus propios webhooks por API todavía,
// "no pantalla web administrativa en esta fase").
app.use("/v2/webhook-subscriptions",verifyToken, WebhookSubscriptions);
app.use("/v2/notifications",verifyToken,Notifications);
// Sugerencias y errores del botón 💬 de la barra (ver current/feedback).
app.use("/v2/feedback",verifyToken, Feedback);
// Los webhooks van ANTES y SIN verifyToken: Mercado Pago no manda nuestro
// JWT (la autenticidad se valida por firma dentro de la ruta). Detrás del
// middleware, las notificaciones rebotarían con 401.
app.use("/v2/lynxpack/webhooks", LynxPackWebhooks);
app.use("/v2/lynxpack",verifyToken, LynxPack);
// Tracking público (Fase 6) -- SIN verifyToken ni Store Token a propósito:
// lo abre el destinatario del envío desde el enlace que le compartió el
// vendedor, nunca alguien con sesión en Lynx. La seguridad real es la
// entropía del token en la URL (ver trackingToken.js), no este middleware.
app.use("/v2/public/tracking", PublicTracking);

//inicio app
// httpServer capturado (no una expresión suelta): así se le puede atar
// 'error' explícitamente. Ver informe "Liquidaciones — Cierre de la
// semana", Parte 1: EADDRINUSE (otro `node index.js` ya escuchando en este
// puerto) es indistinguible de una "muerte silenciosa" si nadie lo loguea
// con un mensaje inequívoco — antes dependía enteramente del handler
// genérico de uncaughtException, que no deja claro CUÁL fue la causa.
const httpServer = app.listen(port, '0.0.0.0', () => {
  console.log(`Servidor corriendo en ${port}`);
  require("./utils/timezoneCheck").checkTimezone({ db: dbPool }); // avisa si el proceso o la base no están en hora argentina
  //deleteDBcurrent()
  //deleteDBlegacy()
  //createDBcurrent()
  //createDBlegacy()
  runMigration()
  // POLLER_ENABLED=false apaga la sincronizacion con Mercado Libre (ambientes
  // de prueba). Ausente o con cualquier otro valor, el poller corre como siempre.
  if (process.env.POLLER_ENABLED === "false") {
    console.log("[poller] Desactivado por POLLER_ENABLED=false");
  } else {
    setInterval(startPoller, 300000);
  }
  // Rondas fijas: cada noche genera los recorridos de mañana y avisa a los
  // choferes (ROUTE_TEMPLATES_JOB=false lo apaga; ver templateJob.js).
  if (process.env.ROUTE_TEMPLATES_JOB !== "false") {
    startTemplateJob({ pool: dbPool, notify: NotifyUser, generationHour: Number(process.env.ROUTE_TEMPLATES_GENERATION_HOUR ?? 20) });
  }
  // Confirmaciones diarias de colectas: todos los días a las 17:00 (hora
  // Argentina) prepara en PENDING las del día siguiente y avisa.
  // CONFIRMATION_PREP_JOB=false lo apaga (ver confirmationPrepJob.js).
  if (process.env.CONFIRMATION_PREP_JOB !== "false") {
    startConfirmationPrepJob({ pool: dbPool, notify: NotifyUser, hour: Number(process.env.CONFIRMATION_PREP_HOUR ?? 17) });
  }
  // Plan diario del planificador: a la mañana arma el formulario de ayer, se
  // lo manda al motor y guarda el plan medido (ver planningJob.js). Apagado
  // salvo PLANNING_JOB=true con PLANNING_MOTOR_URL.
  const planningMotor = PlanningMotor.configDesdeEntorno();
  if (process.env.PLANNING_JOB === "true" && planningMotor) {
    startPlanningJob({ pool: dbPool, motor: (problem) => PlanningMotor.planificar(problem, planningMotor), hour: Number(process.env.PLANNING_HOUR ?? 8) });
  } else if (process.env.PLANNING_JOB === "true") {
    console.log("[planificador] PLANNING_JOB=true pero falta PLANNING_MOTOR_URL: no arranca");
  }
  // Cierre automático de repartos de días anteriores a las 00:00 de Buenos
  // Aires (ver routeAutoCloseJob.js). ROUTE_AUTO_CLOSE_ENABLED=false lo apaga.
  if (process.env.ROUTE_AUTO_CLOSE_ENABLED !== "false") {
    startRouteAutoCloseJob({ pool: dbPool, hour: Number(process.env.ROUTE_AUTO_CLOSE_HOUR ?? 0) });
  }
  // Webhooks salientes (Fase 5) -- dos fases, Fase 7.1 las separa:
  // recompute (recalcula public_status, deja el historial en
  // webhook_events) SIEMPRE encendido -- pura DB, sin ningún llamado
  // externo, y el tracking público (Fase 6) depende de que esto corra
  // para tener cronología real sin que Perfectto necesite webhooks
  // habilitados. delivery (entrega HTTP real a un integrador) sigue
  // APAGADA por defecto -- "no activar webhooks reales" durante este
  // desarrollo. WEBHOOKS_JOB_ENABLED=true la prende; WEBHOOK_ALLOW_INSECURE=true
  // solo para probar contra un receptor http:// local, nunca en producción.
  startRecomputeJob({ pool: dbPool });
  if (process.env.WEBHOOKS_JOB_ENABLED === "true") {
    startDeliveryJob({ pool: dbPool, allowInsecure: process.env.WEBHOOK_ALLOW_INSECURE === "true" });
  }
  // Purga diaria del histórico crudo de ubicaciones (DRIVER_POSITIONS_RETENTION_DAYS,
  // default 90; 0 desactiva la purga). Misma conexión que el resto (dbPool),
  // no una segunda pool.
  startRetentionJob(dbPool, { days: process.env.DRIVER_POSITIONS_RETENTION_DAYS ?? 90 });
  // Chat interno: archiva los mensajes que pasaron el plazo de su canal.
  // CHAT_RETENTION_JOB=false lo apaga.
  if (process.env.CHAT_RETENTION_JOB !== "false") startChatRetentionJob({ pool: dbPool });
  // Turbo automático: cada 15 s hace avanzar las ofertas (anillo vencido →
  // siguiente anillo o escalado a los coordinadores). TURBO_DISPATCH_JOB=false lo apaga.
  if (process.env.TURBO_DISPATCH_JOB !== "false") {
    startTurboJob({ pool: dbPool, notify: NotifyUser, notifyAdmins: Turbo.notifyAdmins });
  }
  // Ofertas de recorridos (no Turbo): vence las pasadas de plazo y avisa si
  // nadie tomó un recorrido. ROUTE_OFFER_JOB=false lo apaga.
  if (process.env.ROUTE_OFFER_JOB !== "false") {
    startOfferJob({ pool: dbPool, notify: NotifyUser, notifyAdmins: Offers.notifyAdmins });
  }
  // QR de las etiquetas de ML ya impresas por la tienda, para Lista de envíos:
  // cada 5 min los baja mientras el envío no salió. ML_LABEL_QR_JOB=false lo apaga.
  if (process.env.ML_LABEL_QR_JOB !== "false") {
    startLabelQrJob({ pool: dbPool });
  }
  // Sincronización automática con Lightdata (GET /externa/envios-colectados)
  // cada ~5 minutos, UNA sola request por tick con ventana móvil [hoy-14,
  // hoy] (ver "LYNX — Validación integral pre-deploy", 2026-10-07, y el
  // comentario al inicio de lightdataJob.js para el diagnóstico completo).
  // LIGHTDATA_POLLER_ENABLED=false lo apaga (por ejemplo, mientras no esté
  // configurado LIGHTDATA_API_TOKEN). El POST /v1/lightdata/sync existente
  // sigue activo en paralelo como fallback/transición.
  //
  // Ya NO se agenda acá un segundo scheduler de reconciliación histórica:
  // el loop día-por-día anterior + el segundo job cada 2h eran la causa
  // confirmada de los HTTP 429 (ráfagas contra el límite de 10/min de
  // Lightdata, compartido con producción). startHistoricalReconciliationJob
  // SIGUE existiendo en lightdataJob.js, reutilizable para una corrida
  // manual/puntual si hiciera falta reconciliar más atrás de 14 días — solo
  // se quitó su invocación automática acá.
  if (!isPollerEnabled(process.env)) {
    console.log("[lightdata] Poller desactivado por LIGHTDATA_POLLER_ENABLED=false");
  } else {
    startLightdataJob({
      pool: dbPool,
      intervalMs: Number(process.env.LIGHTDATA_POLLER_INTERVAL_MS) || 300000,
      daysBack: Number(process.env.LIGHTDATA_POLLER_DAYS_BACK) || undefined,
    });
  }
  // LightData -> Current (adaptador TRANSITORIO, integrations/lightdata):
  // copia el estado de LightData a los envíos que importó (al escanear o el
  // sincronizador) y cierra los terminales.
  if (LightdataCurrent.statusJobNeeded()) {
    LightdataCurrent.startStatusJob({ pool: dbPool, intervalMs: Number(process.env.LIGHTDATA_CURRENT_STATUS_INTERVAL_MS) || 300000 });
  }
  // Sincronizador: trae lo colectado antes de que llegue al depósito.
  // LIGHTDATA_CURRENT_SYNC=shadow (solo registra) | on (crea). Apagado por defecto.
  if (LightdataCurrent.syncMode() !== "off") {
    LightdataCurrent.startSyncJob({ pool: dbPool, intervalMs: Number(process.env.LIGHTDATA_CURRENT_SYNC_INTERVAL_MS) || 300000 });
    // Conciliación diaria por identificadores del día anterior (Nico, 20-oct).
    // LIGHTDATA_RECONCILIATION_JOB=false la apaga.
    if (LightdataCurrent.reconciliationJobEnabled()) LightdataCurrent.startReconciliationJob({ pool: dbPool });
  }
  // Congelado proactivo de Driver Daily Performance / Premio Elite (ver
  // informe "LYNX — Auditoría definitiva del cálculo de Premios Elite"):
  // antes, un día recién se congelaba la primera vez que alguien abría esa
  // semana en Liquidaciones > Choferes, a veces días después de su cierre
  // real — y legacy.envios, sin historial, ya había sobreescrito el estado
  // que tenía al cierre. Este job corre cada pocos minutos y congela apenas
  // pasan las 23:30 Argentina, antes de que ese estado se pierda.
  // DRIVER_DAILY_FREEZE_JOB_ENABLED=false lo apaga.
  if (process.env.DRIVER_DAILY_FREEZE_JOB_ENABLED === "false") {
    console.log("[driver-daily-freeze] Desactivado por DRIVER_DAILY_FREEZE_JOB_ENABLED=false");
  } else {
    startDriverDailyFreezeJob({
      pool: dbPool,
      intervalMs: Number(process.env.DRIVER_DAILY_FREEZE_INTERVAL_MS) || 300000,
    });
  }
});

// Sin este listener, un EADDRINUSE (otra instancia de node index.js ya
// corriendo en este puerto) o cualquier otro error del socket de escucha
// queda indistinguible de "el proceso murió sin razón" — el mensaje acá es
// inequívoco, y el proceso sale con código 1 (nunca 0) para que quede
// clarísimo en server/logs/crash.log que fue ESTO, no un misterio.
httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`❌ El puerto ${port} ya está en uso — ¿hay otro "node index.js" corriendo? Cerralo antes de levantar este.`);
  } else {
    console.error('❌ Error en el servidor HTTP:', err);
  }
  process.exitCode = 1;
  process.exit(1);
});
