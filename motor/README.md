# Motor del planificador — R2

Servicio que recibe el formulario de un día (`PlanningProblem` v1) y devuelve
los recorridos (`PlanningSolution` v1). Usa PyVRP para armar los recorridos y
Valhalla para los tiempos de viaje. **No tiene acceso a la base ni guarda
nada**: el backend arma el formulario (R1), lo manda, retira la respuesta y la
pasa por el corrector.

Todo lo configurable llega en `reglas` del formulario, que sale de
`server/current/planning/config.json`: horarios, tope por vehículo, modo
(`eficiente` / `parejo`), tipo de matriz y `minutos_por_cruce_de_grupo`.

## Qué hace con cada cosa

| Caso | Qué hace el motor |
|---|---|
| Envío sin coordenadas | Queda sin asignar: `SIN_COORDENADAS`. |
| Envío que no llega antes del corte | Queda sin asignar: `NO_LLEGA_AL_CORTE`. Nunca planifica una visita tarde. |
| Más envíos que lugar en los choferes | Los que sobran quedan sin asignar: `SIN_CAPACIDAD`. |
| Salida anticipada (`"anticipada": true`: 09:30, 12:30) | Sale una parte de los choferes solo con los envíos que ya ingresaron (`ingreso` al menos `minutos_cierre_de_salida` antes). Salen tantos como recorridos de la carga mínima se pueden armar; si no alcanza para uno, esos envíos esperan a la salida siguiente. Si hay más envíos listos que lugar, van los de la zona más lejana al depósito y el resto espera. Cada chofer sale una sola vez. |
| Zona con salida propia (CABA) | No la visita antes de que esa salida pueda llegar. |
| Modo `parejo` | Baja el tope al promedio del día + 10% (mínimo: la carga mínima), para repartir entre más choferes. |
| `minutos_por_cruce_de_grupo` > 0 | Le cuesta mezclar en un recorrido paquetes de grupos de estanterías distintos (`envios[].grupo`). |
| Sublogística con `territorio` | Se lleva, sin tope, la parte que le toca de cada partido (`{"PILAR": 0.7}` = 7 de cada 10), empezando por lo más lejano al depósito. Lo que no pide lo reparten los choferes. Sin territorio no recibe nada. |

## Uso

```bash
# desde la raíz del repo
docker build -f motor/Dockerfile -t lynx-motor:0.2.0 .
docker run -d --name lynx-motor --network host \
  -e MOTOR_TOKEN=... -e VALHALLA_URL=http://127.0.0.1:8170 -e MOTOR_CACHE=/cache -v lynx-motor-cache:/cache \
  lynx-motor:0.2.0
```

| Pedido | Respuesta |
|---|---|
| `GET /salud` | `{"ok": true, "version": ...}` (sin token) |
| `POST /planes` con `{"problem": <formulario>, "segundos": 300}` | `202 {"id": ..., "estado": "en_cola"}`; `422` con el detalle si el formulario no cumple el esquema |
| `GET /planes/<id>` | `estado`: `en_cola`, `matriz`, `calculando`, `listo` (trae `solution`) o `error` |

Calcula un plan por vez y recuerda los últimos 20 solo en memoria.

| Variable | Por defecto | Para qué |
|---|---|---|
| `MOTOR_PUERTO` | 8180 | Puerto. |
| `MOTOR_TOKEN` | (vacío) | Si está, cada pedido lleva `Authorization: Bearer <token>`. |
| `VALHALLA_URL` | `http://127.0.0.1:8170` | De dónde saca los tiempos de viaje. |
| `MOTOR_CACHE` | (sin caché) | Carpeta donde guarda las matrices ya pedidas. |
| `MOTOR_SEGUNDOS` | 300 | Tiempo de cálculo si el pedido no lo dice (tope 1800). |

## Probar

```bash
cd motor && python -m unittest discover tests        # sin Valhalla
python -m lynx_motor.cli problem.json --matriz-guardada <día exportado> --segundos 120 > solution.json
```

## Cómo se verificó (2-dic-2026)

- 15 pruebas (reglas del motor y el servicio HTTP), sin Valhalla.
- Un día real (10-nov, 2.303 envíos, 84 choferes, tránsito ×1,5): el corrector
  de R1 da la respuesta por válida, 2.173 visitas a tiempo, 0 tarde, 0 reglas
  rotas, 64 recorridos.
- El servicio, contra Valhalla, con una muestra de 80 envíos.

## Lo que falta

- Probar un día real completo con las salidas anticipadas (lo de arriba se midió antes de tenerlas).
- En la salida general todavía no mira la hora de ingreso: supone que a las 15:30 está todo en el depósito.
