"""El motor como servicio HTTP. Sin estado en disco (salvo la caché de matrices) y sin acceso a la base.

  GET  /salud        -> {"ok": true, "version": ..., "en_cola": n}
  POST /planes       -> cuerpo {"problem": <formulario>, "segundos": 300}  => 202 {"id": ..., "estado": "en_cola"}
  GET  /planes/<id>  -> {"estado": "en_cola" | "matriz" | "calculando" | "listo" | "error", "avance": ..., "solution": ..., "error": ...}

Calcula un plan por vez (los demás esperan en la cola) y recuerda los últimos
planes solo en memoria: quien lo llama guarda la respuesta. Si hay MOTOR_TOKEN,
cada pedido tiene que traer «Authorization: Bearer <token>».

Variables: MOTOR_PUERTO (8180), MOTOR_TOKEN, VALHALLA_URL, MOTOR_CACHE,
MOTOR_SEGUNDOS (300, tope 1800), MOTOR_MATRIZ (valhalla | recta, esta última solo para pruebas).
"""
import hmac
import json
import os
import queue
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import NOMBRE, VERSION, esquemas, matriz
from .resolver import MATRICES, puntos_y_zonas, resolver

TOKEN = os.environ.get("MOTOR_TOKEN", "")
SEGUNDOS = int(os.environ.get("MOTOR_SEGUNDOS", "300"))
SEGUNDOS_MAX = 1800
RECORDAR = 20
CUERPO_MAX = 20 * 1024 * 1024

planes = {}  # id -> estado (en memoria)
cola = queue.Queue()
candado = threading.Lock()


def calcular(problem, segundos, avisar):
    puntos, zonas = puntos_y_zonas(problem)
    avisar("matriz")
    if os.environ.get("MOTOR_MATRIZ") == "recta":
        T, D = matriz.recta(puntos)
    else:
        v = matriz.Valhalla(os.environ.get("VALHALLA_URL", "http://127.0.0.1:8170"), cache=os.environ.get("MOTOR_CACHE"),
                            avisar=lambda hechos, total: avisar("matriz", f"{hechos}/{total} bloques"))
        tipo = MATRICES.get((problem["reglas"].get("motor") or {}).get("matriz", "C"), "hibrida")
        T, D = v.matriz(puntos, zonas, tipo)
    solution = resolver(problem, T, D, puntos, zonas, segundos=segundos, avisar=avisar)
    mal = esquemas.errores_respuesta(solution)
    if mal:
        raise RuntimeError("La respuesta no cumple el esquema: " + "; ".join(mal[:3]))
    return solution


def trabajar():
    while True:
        pid, problem, segundos = cola.get()
        plan = planes.get(pid)
        if plan is None:
            continue

        def avisar(estado, avance=None, plan=plan):
            plan["estado"], plan["avance"] = estado, avance

        try:
            plan["solution"] = calcular(problem, segundos, avisar)
            plan["estado"], plan["avance"] = "listo", None
        except Exception as e:  # el error queda en el plan; el servicio sigue
            plan["estado"], plan["error"] = "error", str(e)
        plan["fin"] = time.time()


class Pedido(BaseHTTPRequestHandler):
    server_version = f"{NOMBRE}/{VERSION}"

    def log_message(self, fmt, *args):  # sin datos del pedido en el log
        print(f"{self.log_date_time_string()} {self.command} {self.path.split('?')[0]} {args[1] if len(args) > 1 else ''}", flush=True)

    def responder(self, codigo, cuerpo):
        datos = json.dumps(cuerpo, ensure_ascii=False).encode()
        self.send_response(codigo)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(datos)))
        self.end_headers()
        self.wfile.write(datos)

    def permitido(self):
        if not TOKEN:
            return True
        dado = self.headers.get("Authorization", "")
        if hmac.compare_digest(dado.encode(), f"Bearer {TOKEN}".encode()):
            return True
        self.responder(401, {"error": "Falta el token o no es válido"})
        return False

    def do_GET(self):
        ruta = self.path.split("?")[0].rstrip("/")
        if ruta == "/salud":
            return self.responder(200, {"ok": True, "motor": NOMBRE, "version": VERSION, "en_cola": cola.qsize()})
        if not self.permitido():
            return
        if ruta.startswith("/planes/"):
            plan = planes.get(ruta.split("/")[2])
            if not plan:
                return self.responder(404, {"error": "No existe ese plan (el motor solo recuerda los últimos)"})
            return self.responder(200, {k: v for k, v in plan.items() if k not in ("fin",) and v is not None})
        self.responder(404, {"error": "Ruta desconocida"})

    def do_POST(self):
        if not self.permitido():
            return
        if self.path.split("?")[0].rstrip("/") != "/planes":
            return self.responder(404, {"error": "Ruta desconocida"})
        largo = int(self.headers.get("Content-Length") or 0)
        if not 0 < largo <= CUERPO_MAX:
            return self.responder(413, {"error": "Cuerpo vacío o demasiado grande"})
        try:
            cuerpo = json.loads(self.rfile.read(largo))
            problem = cuerpo["problem"]
            segundos = int(cuerpo.get("segundos") or SEGUNDOS)
        except Exception:
            return self.responder(400, {"error": "Se espera {\"problem\": <formulario>, \"segundos\": n}"})
        if not 1 <= segundos <= SEGUNDOS_MAX:
            return self.responder(400, {"error": f"segundos debe estar entre 1 y {SEGUNDOS_MAX}"})
        mal = esquemas.errores_formulario(problem)
        if mal:
            return self.responder(422, {"error": "El formulario no cumple el esquema", "detalle": mal})
        pid = uuid.uuid4().hex
        with candado:
            terminados = sorted((p["fin"], k) for k, p in planes.items() if p.get("fin"))
            for _, k in terminados[:max(0, len(terminados) - RECORDAR + 1)]:
                planes.pop(k, None)
            planes[pid] = {"id": pid, "estado": "en_cola", "fecha": problem["fecha"], "avance": None, "solution": None, "error": None, "fin": None}
        cola.put((pid, problem, segundos))
        self.responder(202, {"id": pid, "estado": "en_cola"})


def main():
    threading.Thread(target=trabajar, daemon=True).start()
    puerto = int(os.environ.get("MOTOR_PUERTO", "8180"))
    print(f"{NOMBRE} {VERSION} en :{puerto}", flush=True)
    ThreadingHTTPServer(("0.0.0.0", puerto), Pedido).serve_forever()


if __name__ == "__main__":
    main()
