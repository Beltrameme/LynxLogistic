# Procesos automáticos del backend

Todos corren **dentro del mismo proceso Node** que la API (`index.js`), sin cron externo ni infraestructura aparte. El patrón es siempre el mismo: un `setInterval` corto (minutos), una función idempotente que chequea qué falta hacer y lo hace, y un flag de ENV que lo apaga. Ninguno usa `node-cron` ni un timer calculado para dispararse en un instante exacto — ver la sección "¿Por qué polling y no un timer a hora fija?" más abajo para el motivo.

Arrancan todos dentro del callback de `httpServer.listen(...)` en [`index.js`](index.js).

---

## LightData Poller

**Qué hace**: sincroniza `legacy.envios` contra la API externa de Lightdata (`GET /externa/envios-colectados`) — trae altas/cambios de estado de los envíos del día.

**Cuándo corre**: cada tick sincroniza **HOY completo** (00:00:00–23:59:59 Argentina) y, si todavía no pasó la hora de reconciliación (por defecto antes de las 03:00 AR), también **AYER completo** — para capturar cambios tardíos de Lightdata sobre el día anterior sin repetir esa consulta durante todo el día siguiente.

Implementación: [`legacy/lightdata/lightdataJob.js`](legacy/lightdata/lightdataJob.js).

**Variables ENV**:
| Variable | Default | Uso |
|---|---|---|
| `LIGHTDATA_POLLER_ENABLED` | (activo) | `false` lo apaga por completo |
| `LIGHTDATA_POLLER_INTERVAL_MS` | `300000` (5 min) | frecuencia del tick |
| `LIGHTDATA_RECONCILE_UNTIL_HOUR` | `3` | hasta qué hora AR también reconcilia AYER |
| `LIGHTDATA_API_BASE_URL` | `https://apiexterna.lightdata.com.ar/externa` | base de la API externa |
| `LIGHTDATA_API_TOKEN` | — | token de autenticación contra Lightdata (sin esto, el poller falla en cada tick) |

**Cómo deshabilitarlo**: `LIGHTDATA_POLLER_ENABLED=false`.

**Nota**: `POST /v1/lightdata/sync` sigue existiendo como endpoint manual — fallback/transición, no un proceso automático.

---

## Driver Daily Freeze

**Qué hace**: congela (`driver_daily_snapshot`, inmutable desde ahí) la Performance diaria y el Premio Elite de cada Driver apenas cierra su día operativo. `legacy.envios` **no tiene historial** — cada sync de Lightdata sobreescribe `estado`/`fecha_estado` con el valor más reciente — así que si el congelado tarda en correr, para cuando lo hace ya puede estar viendo un estado posterior al del cierre real (caso auditado con evidencia real: un envío "Nadie" a las 21:46 terminó viéndose como "Entregado" al día siguiente porque el freeze corrió tarde). Este job existe para que eso no pase.

**Cuándo corre**: un día se puede congelar en cuanto pasan las **23:30 hora Argentina** de ESE día (`isDayClosed`, único lugar del código que define esta hora — cambiarla ahí alcanza). El job hace polling cada 5 minutos por defecto y, en cada tick, revisa los últimos 3 días (`LOOKBACK_DAYS`, fijo en el código) buscando algún día ya cerrado que todavía no tenga snapshot — si no hay ninguno, el tick es una sola consulta barata (`SELECT DISTINCT fecha...`) y no hace nada más.

Implementación: [`legacy/driverLiquidaciones/driverDailyFreezeJob.js`](legacy/driverLiquidaciones/driverDailyFreezeJob.js).

**Variables ENV**:
| Variable | Default | Uso |
|---|---|---|
| `DRIVER_DAILY_FREEZE_JOB_ENABLED` | (activo) | `false` lo apaga |
| `DRIVER_DAILY_FREEZE_INTERVAL_MS` | `300000` (5 min) | frecuencia del tick |

**Cómo deshabilitarlo**: `DRIVER_DAILY_FREEZE_JOB_ENABLED=false`.

**Cuándo genera snapshots**: la primera vez que, en un tick, un día del rango `[hoy - 3, hoy]` está cerrado (pasaron las 23:30 de ESE día) y todavía no existe una fila en `driver_daily_snapshot` para esa fecha. A partir de ahí ese día queda inmutable para siempre — ningún ajuste posterior (override, cambio de tarifa, corrección operativa) lo vuelve a tocar; las correcciones sobre un día ya cerrado se aplican vía Settlement Adjustments, nunca reescribiendo el snapshot.

**Qué ocurre si el servidor estuvo apagado a las 23:30**: el job se auto-cura solo. Al reiniciar, `runOnStart` dispara un tick inmediato, y como mira hacia atrás 3 días (`LOOKBACK_DAYS`), congela cualquier día cerrado que haya quedado pendiente dentro de esa ventana — sin intervención manual. Si el downtime fue más largo (>3 días), existe una segunda red de seguridad totalmente independiente de este job: `ensureRangeSnapshots` (la misma función) también se llama on-demand desde el flujo normal de lectura de Liquidaciones (`fetchDaysForRequestedPeriod`) la primera vez que alguien abre esa semana — así que un día jamás queda sin congelar de forma permanente, aunque si pasó mucho tiempo desde el cierre real, corre el mismo riesgo de ver un estado ya sobreescrito por Lightdata (limitación de fondo de `legacy.envios`, no de este job).

---

## Retention Job (posiciones de choferes)

**Qué hace**: purga de `driver_positions` (histórico crudo de ubicaciones GPS) todo registro más viejo que N días.

**Frecuencia**: corre una vez al arrancar y después cada **24 horas** (`setInterval` fijo, no configurable por env).

Implementación: [`current/driver/locationService.js`](current/driver/locationService.js) (`startRetentionJob`).

**Variables ENV**:
| Variable | Default | Uso |
|---|---|---|
| `DRIVER_POSITIONS_RETENTION_DAYS` | `90` | antigüedad máxima a conservar; `0` (o cualquier valor `<= 0`) desactiva la purga por completo |

---

## Rondas Fijas / Route Templates

**Qué hace**: genera los recorridos (rondas) del día a partir de las rondas fijas configuradas y avisa a los choferes asignados.

**Cuándo corre**: hace polling cada 1 minuto (fijo en el código). En cada tick asegura que existan los recorridos de HOY (si el servidor estuvo caído a la noche, los genera apenas arranca) y, a partir de la `generationHour` configurada (20:00 AR por defecto), también genera los de MAÑANA. Todo es idempotente — un recorrido ya generado no se vuelve a crear.

Implementación: [`current/routes/templateJob.js`](current/routes/templateJob.js).

**Variables ENV**:
| Variable | Default | Uso |
|---|---|---|
| `ROUTE_TEMPLATES_JOB` | (activo) | `false` lo apaga |
| `ROUTE_TEMPLATES_GENERATION_HOUR` | `20` | hora AR desde la que también genera los recorridos de mañana |

**Cómo deshabilitarlo**: `ROUTE_TEMPLATES_JOB=false`.

---

## Confirmaciones diarias de Colectas

**Qué hace**: todos los días, a partir de las 17:00 hora Argentina, prepara en PENDING las confirmaciones de las colectas de mañana (incluso si ya estaban ACCEPTED) y avisa a los choferes asignados. "Preparar" y "avisar" están desacoplados a propósito: preparar se reclama una única vez por fecha (`INSERT ... ON CONFLICT DO NOTHING` sobre `route_confirmation_prep_log`), pero avisar se reintenta en **cada** tick posterior a las 17:00, haya preparado algo ese tick o no — así, si el envío de push falla (proveedor caído, proceso que muere a mitad de camino), el próximo tick lo recupera solo, sin volver a tocar `driver_confirmation`. Nunca resetea recorridos `IN_PROGRESS`/`COMPLETED`/`CANCELLED`, ni los de otras fechas, ni la asignación habitual (`route_template_departures.default_driver_id`).

**Cuándo corre**: polling cada 1 minuto (fijo en el código). Seguro de correr en varias instancias del backend a la vez: la preparación es atómica a nivel de base (nunca se prepara dos veces la misma fecha) y el aviso usa `FOR UPDATE SKIP LOCKED` por recorrido (nunca se avisa dos veces el mismo), sin necesitar coordinación extra entre instancias.

Implementación: [`current/routes/confirmationPrepJob.js`](current/routes/confirmationPrepJob.js).

**Variables ENV**:
| Variable | Default | Uso |
|---|---|---|
| `CONFIRMATION_PREP_JOB` | (activo) | `false` lo apaga |
| `CONFIRMATION_PREP_HOUR` | `17` | hora AR desde la que prepara y avisa las colectas de mañana |

**Cómo deshabilitarlo**: `CONFIRMATION_PREP_JOB=false`.

---

## Mercado Libre Poller

**Qué hace**: importa pedidos/entregas nuevas de Mercado Libre para las cuentas con `auto_entry = true`.

**Cuándo corre**: `setInterval` cada 5 minutos (fijo en el código, sin variable ENV para el intervalo). A diferencia de los demás jobs, no corre inmediatamente al arrancar — el primer tick es a los 5 minutos de iniciado el proceso.

Implementación: [`utils/poller.js`](utils/poller.js).

**Variables ENV**:
| Variable | Default | Uso |
|---|---|---|
| `POLLER_ENABLED` | (activo) | `false` lo apaga |

**Cómo deshabilitarlo**: `POLLER_ENABLED=false`.

---

## ¿Por qué polling cada pocos minutos y no un timer a hora fija?

Los cuatro jobs "diarios" (LightData, Driver Daily Freeze, Rondas Fijas, y en menor medida Retention) podrían, en teoría, implementarse como un timer que calcula los milisegundos hasta la próxima hora objetivo y dispara una sola vez. Se decidió **no** hacerlo así, por una razón técnica concreta y no estética:

**Un timer de disparo único no sobrevive un reinicio en el momento exacto.** Si el proceso se cae o se redeploya justo antes/durante la hora objetivo (algo que pasa en la práctica — deploys, reinicios de PM2, caídas), ese timer nunca se vuelve a programar solo, y el trabajo de ese día se pierde hasta el día siguiente. En el caso puntual de **Driver Daily Freeze**, esto es particularmente grave: es exactamente el bug que el job fue creado para resolver (`legacy.envios` sin historial → si el freeze no corre cerca del cierre real, el próximo sync de Lightdata pisa el estado y el día queda mal congelado para siempre).

El patrón usado acá — polling corto + chequeo idempotente ("¿ya pasó la hora Y todavía falta hacer el trabajo?") — se autocura solo: cualquier tick posterior al reinicio detecta el trabajo pendiente y lo hace, sin lógica adicional de "recuperación tras caída". Es el mismo criterio en los tres jobs de intervalo corto de este backend (`lightdataJob.js`, `templateJob.js`, `driverDailyFreezeJob.js`), no una decisión aislada de uno solo.

Adicionalmente, específico de Driver Daily Freeze: el intervalo de 5 minutos no es arbitrario — es el mismo orden que el intervalo del propio LightData Poller (`LIGHTDATA_POLLER_INTERVAL_MS`, también 5 min por defecto), que es la fuente que puede sobreescribir el estado de un envío. Bajar la frecuencia del freeze (por ejemplo a 30 min) ampliaría la ventana en la que un sync de Lightdata puede llegar a pisar el estado de un envío antes de que el freeze lo capture — reintroduciendo, en menor medida, el mismo problema que el job fue creado para eliminar.

El costo de este polling frecuente es despreciable: cuando no hay nada por congelar, cada tick es una sola consulta `SELECT DISTINCT fecha ... WHERE fecha = ANY(...)` acotada a 3 fechas, sin ningún cálculo pesado. El trabajo real (cargar contexto de pricing + ventana de envíos + clasificar Premio Elite) solo se ejecuta la primera vez que un día pasa su hora de cierre, nunca en los ticks siguientes sobre ese mismo día.

**Conclusión**: se mantiene el polling tal cual está. No se modificó el comportamiento funcional de ningún job en esta revisión.
