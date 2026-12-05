# Planificador de recorridos — R1

Las dos puntas del planificador, sin el motor (el motor es R2 y corre aparte,
sin acceso a la base). Definición completa en el doc «R1 · Formulario y
corrector del planificador».

| Pieza | Archivo | Qué hace |
|---|---|---|
| Formulario (`PlanningProblem`) | `schema/planning-problem.v1.json` | Un día de reparto: depósito, reglas, envíos y choferes. Solo ids y coordenadas. |
| Respuesta (`PlanningSolution`) | `schema/planning-solution.v1.json` | Recorridos por chofer y envíos sin asignar con su motivo. También sirve para lo que pasó de verdad (paradas con `hecho`). |
| Configuración | `config.json` | **Todo lo que se puede cambiar sin tocar código**: horarios, topes, carga objetivo, modo del motor (`eficiente` / `parejo`), matriz y cuánto cuesta mezclar partidos en un carrito (`minutos_por_cruce_de_grupo`; 0 = libre), depósito, hasta qué distancia del depósito una ubicación es válida (`radio_maximo_km`; más lejos o en 0,0 = sin ubicación), qué partidos forman cada zona, y qué es cada cuenta de LightData (chofer, sublogística o no chofer) con su tarifa y, si es sublogística, su territorio (qué parte de cada partido se lleva). Cada día se puede pisar al armar el formulario. |
| Reglas | `rules.js` | Lee `config.json` y expone las reglas por defecto y las listas de cuentas. |
| Armado | `problemBuilder.js` | Formulario + línea base de un día ya trabajado, desde la base, en solo lectura. |
| Corrector (`SolutionEvaluator`) | `evaluator.js` | Recorre cada plan con la matriz real y mide visitas a tiempo, km, carga por chofer, sin asignar, ingreso, valor, reglas rotas y, con hechos, el cumplimiento real. |
| Validación | `schemaCheck.js` | Valida contra los dos esquemas, sin dependencias. El motor usa los mismos archivos. |

## Probar

```bash
npx jest current/planning                    # sin base
node scripts/planning-dia.js 2026-11-25 out  # arma un día real (solo lectura) y mide lo real
```

## Cómo se verificó (1-dic-2026)

- Los 17 días hábiles del 3 al 27-nov arman un formulario y una línea base válidos.
- Sobre esos 17 días, el corrector da exactamente los mismos números que el
  del laboratorio (visitas a tiempo, tarde y km), con tránsito ×1 y ×1,5.

## Plan diario — R2

| Pieza | Archivo | Qué hace |
|---|---|---|
| Cliente del motor | `motorClient.js` | Le manda el formulario al motor (`motor/`, servicio aparte) y retira la respuesta. |
| Guardado | `planStore.js` | Una fila por día en `public.planning_plans`: la respuesta del motor y las dos mediciones. |
| Trabajo diario | `planningJob.js` | Entre las 08:00 y las 12:00 (Buenos Aires) hace el plan de ayer, una sola vez. Si falla, queda como error con el motivo. |
| Consultas | `planningRoutes.js` | `/v2/planning`, solo Admin Total: lista de días, detalle de un día y calcular un día a elección. |

Es una medición: no asigna envíos ni toca recorridos. Viene apagado; se prende
con `PLANNING_JOB=true` y `PLANNING_MOTOR_URL` (ver `.env.example`). Calcular
un día a mano (`POST /v2/planning/plans/AAAA-MM-DD/run`) solo necesita
`PLANNING_MOTOR_URL`.

El corrector de este lado no tiene los tiempos de viaje: revisa las reglas, y
los horarios y km del plan se guardan como los informa el motor
(`plan_eval.segun_motor`).

Salidas anticipadas (09:30 y 12:30, `"anticipada": true` en `config.json`): sale
una parte de los choferes solo con lo que ya ingresó al depósito. El ingreso de
cada envío es su hora de colecta en LightData.
