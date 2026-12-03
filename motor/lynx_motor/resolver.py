"""Del formulario (PlanningProblem v1) a la respuesta (PlanningSolution v1).

Modelo, el mismo que mide el corrector de R1:
  · cada chofer sale del depósito una sola vez y no vuelve (si
    `recorrido_abierto`): a la hora de la ola general o, antes, en una
    salida anticipada;
  · salida anticipada (09:30, 12:30): lleva solo envíos que ya ingresaron al
    depósito (`ingreso` al menos `minutos_cierre_de_salida` antes). Salen
    tantos choferes como recorridos de la carga mínima se pueden armar; si no
    alcanza para uno, esos envíos esperan a la salida siguiente. Estos
    recorridos no esperan a la ola de la zona;
  · un envío de una zona con ola propia (CABA) no se visita antes de que esa
    ola pueda llegar: salida de la zona + viaje desde el depósito;
  · nadie se visita después del corte: lo que no entra queda «sin asignar»
    con su motivo, y decide una persona;
  · tope de envíos por chofer según su vehículo. En modo «parejo» el tope
    baja al promedio del día + 10% (nunca menos que la carga mínima), para
    que salgan casi todos con una carga parecida;
  · `minutos_por_cruce_de_grupo`: cuánto le cuesta al plan que un recorrido
    pase de un grupo de estanterías a otro (0 = no importa).
  · una sublogística se lleva, sin tope, la parte que le toca de cada grupo
    de su `territorio` (1 = todos), empezando por lo más lejano al depósito.
"""
import math
import time

import numpy as np

from . import NOMBRE, VERSION

PREMIO = 10_000_000  # lo que «vale» asignar un envío: siempre más que cualquier viaje
MATRICES = {"A": "completa", "C": "hibrida", "completa": "completa", "hibrida": "hibrida"}


def _seg(hhmm):
    h, m = hhmm.split(":")
    return int(h) * 3600 + int(m) * 60


def _hhmm(seg):
    seg = int(round(seg))
    return f"{(seg // 3600) % 24:02d}:{(seg % 3600) // 60:02d}"


def _salida_de_zona(reglas, zona):
    """Igual que salidaDeZona de rules.js."""
    todas = [s for s in reglas["salidas"] if not s.get("anticipada")] or reglas["salidas"]
    generales = [s for s in todas if not s.get("zonas")]
    base = min(_seg(s["hora"]) for s in (generales or todas))
    propias = [s for s in todas if zona and zona in (s.get("zonas") or [])]
    return max(_seg(s["hora"]) for s in propias) if propias else base


def _salidas_anticipadas(reglas):
    """Igual que salidasAnticipadas de rules.js."""
    general = _salida_de_zona(reglas, None)
    return sorted({_seg(s["hora"]) for s in reglas["salidas"] if s.get("anticipada") and _seg(s["hora"]) < general})


def _ingresado_para(envio, fecha, salida, reglas):
    """Igual que ingresadoPara de rules.js."""
    ingreso = envio.get("ingreso") or ""
    if len(ingreso) < 16 or ingreso[10] != "T":
        return False
    if ingreso[:10] != fecha:
        return ingreso[:10] < fecha
    cierre = int(round(reglas.get("minutos_cierre_de_salida", 10) * 60))
    return _seg(ingreso[11:16]) + cierre <= salida


def puntos_y_zonas(problem):
    """Depósito + lugares distintos con coordenadas, y la zona de cada uno (sin zona: la del vecino más cercano)."""
    from .matriz import hav
    dep = (problem["deposito"]["lat"], problem["deposito"]["lng"])
    zona_de = {}
    for e in problem["envios"]:
        if e.get("lat") is not None and e.get("lng") is not None:
            p = (round(e["lat"], 6), round(e["lng"], 6))
            zona_de[p] = zona_de.get(p) or e.get("zona")
    puntos = [dep] + sorted(zona_de)
    conocidos = [(p, z) for p, z in zona_de.items() if z]
    zonas = [None]
    for p in puntos[1:]:
        z = zona_de[p]
        if z is None and conocidos:
            z = min(conocidos, key=lambda c: hav(c[0], p))[1]
        zonas.append(z)
    return puntos, zonas


def resolver(problem, T, D, puntos, zonas, segundos=300, semilla=1, avisar=None):
    """T, D: matrices de `puntos` (0 = depósito). Devuelve la respuesta completa."""
    from pyvrp import Client, Depot, ProblemData, VehicleType, solve
    from pyvrp.stop import MaxRuntime

    t0 = time.time()
    reglas = problem["reglas"]
    motor = reglas.get("motor") or {}
    corte = _seg(reglas["corte"])
    parada = int(round(reglas["minutos_por_parada"] * 60))
    salida_general = _salida_de_zona(reglas, None)
    pos = {p: i for i, p in enumerate(puntos)}
    zona_punto = dict(zip(puntos, zonas))

    sin_asignar, visitables = [], []
    for e in problem["envios"]:
        if e.get("lat") is None or e.get("lng") is None:
            sin_asignar.append({"envio_id": e["id"], "motivo": "SIN_COORDENADAS"})
        else:
            p = (round(e["lat"], 6), round(e["lng"], 6))
            visitables.append((e, pos[p], e.get("zona") or zona_punto[p]))

    # Sublogísticas: territorio exclusivo y sin tope. Sus envíos no entran al reparto de choferes.
    recorridos = []
    piden = {}  # grupo -> [(sublogística, parte)]
    for c in sorted(problem["choferes"], key=lambda c: c["id"]):
        if c["tipo"] == "sublogistica":
            for g, parte in (c.get("territorio") or {}).items():
                piden.setdefault(g, []).append((c["id"], parte))
    por_grupo = {}
    resto = []
    for v in visitables:
        g = v[0].get("grupo")
        (por_grupo.setdefault(g, []) if g in piden else resto).append(v)
    de_sub = {}
    for g, vs in sorted(por_grupo.items()):
        vs.sort(key=lambda v: (-int(T[0, v[1]]), v[0]["id"]))  # lo más lejano primero
        desde = 0
        for cid, parte in piden[g]:
            hasta = min(len(vs), desde + math.ceil(parte * len(vs) - 1e-9))
            de_sub.setdefault(cid, []).extend(vs[desde:hasta])
            desde = hasta
        resto += vs[desde:]  # lo que nadie pidió lo reparten los choferes
    for cid, vs in sorted(de_sub.items()):
        orden, actual, faltan = [], 0, list(vs)
        while faltan:  # orden simple: siempre el más cercano; la sublogística lo reparte entre sus vehículos
            k = min(range(len(faltan)), key=lambda i: T[actual, faltan[i][1]])
            orden.append(faltan.pop(k))
            actual = orden[-1][1]
        recorridos.append({"chofer_id": cid, "salida": None, "paradas": [{"envio_id": e["id"]} for e, _, _ in orden]})

    choferes = sorted((c for c in problem["choferes"] if c["tipo"] != "sublogistica"), key=lambda c: c["id"])
    if resto and not choferes:
        sin_asignar += [{"envio_id": e["id"], "motivo": "SIN_CHOFERES"} for e, _, _ in resto]
        resto = []

    dep = problem["deposito"]
    cruce = int(round((motor.get("minutos_por_cruce_de_grupo") or 0) * 60))

    def repartir(envios, salen, salida, tope, por_zona, limite):
        """Arma los recorridos de una salida. Devuelve (recorridos, posiciones asignadas, viaje directo y hora mínima de cada envío)."""
        idx = np.array([0] + [i for _, i, _ in envios])
        Tm = np.ascontiguousarray((T[np.ix_(idx, idx)] * reglas.get("factor_transito", 1)).astype(np.int64))
        Dm = np.ascontiguousarray(D[np.ix_(idx, idx)].astype(np.int64))
        if reglas.get("recorrido_abierto", True):
            Tm[:, 0] = 0
        temprano = [0]
        for k, (e, _, z) in enumerate(envios, start=1):
            s = _salida_de_zona(reglas, z) if por_zona else salida
            temprano.append(s + int(Tm[0, k]) if s > salida else 0)
        Pen = np.zeros_like(Tm)
        if cruce:
            g = np.array(["\0"] + [e.get("grupo") or "\0sin" for e, _, _ in envios])
            Pen = np.where(g[:, None] != g[None, :], cruce, 0).astype(np.int64)
            Pen[0, :] = 0
            Pen[:, 0] = 0
        por_tipo = {}
        for c in salen:
            por_tipo.setdefault(c["vehiculo"], []).append(c["id"])
        tipos = sorted(por_tipo)
        clientes = [Client(x=int(e["lng"] * 1e5), y=int(e["lat"] * 1e5), delivery=[1], service_duration=parada,
                           tw_early=temprano[k], tw_late=corte, prize=PREMIO, required=False)
                    for k, (e, _, _) in enumerate(envios, start=1)]
        vehiculos = [VehicleType(num_available=len(por_tipo[v]), capacity=[int(tope[v])], tw_early=salida,
                                 tw_late=corte + parada, unit_distance_cost=1, unit_duration_cost=1, name=v) for v in tipos]
        data = ProblemData(clients=clientes, depots=[Depot(x=int(dep["lng"] * 1e5), y=int(dep["lat"] * 1e5))],
                           vehicle_types=vehiculos, distance_matrices=[np.ascontiguousarray(Pen)], duration_matrices=[Tm])
        if avisar:
            avisar("calculando")
        sol = solve(data, stop=MaxRuntime(limite), seed=semilla, display=False).best
        armados, asignados = [], set()
        for ruta in sol.routes():
            visitas = list(ruta.visits())
            if not visitas:
                continue
            t, prev, paradas = salida, 0, []
            for c in visitas:
                viaje = int(Tm[prev, c])
                t = max(t + viaje, temprano[c])
                paradas.append({"envio_id": envios[c - 1][0]["id"], "llegada": _hhmm(t),
                                "viaje_min": round(viaje / 60, 1), "km": round(float(Dm[prev, c]) / 1000, 2)})
                t += parada
                prev = c
                asignados.add(c)
            armados.append({"chofer_id": por_tipo[tipos[ruta.vehicle_type()]].pop(0), "salida": _hhmm(salida), "paradas": paradas})
        return armados, asignados, [int(x) for x in Tm[0]], temprano

    tope = dict(reglas["capacidad"])
    libres = list(choferes)
    total = len(resto)

    # Salidas anticipadas: una parte de los choferes sale antes, solo con lo que ya está en el depósito.
    carga_min = max(1, int(reglas["carga_objetivo"]["min"]))
    for salida in _salidas_anticipadas(reglas):
        listos = [v for v in resto if _ingresado_para(v[0], problem["fecha"], salida, reglas)]
        cuantos = min(len(libres), len(listos) // carga_min)
        if not cuantos:
            continue  # no alcanza para un recorrido: esperan a la salida siguiente
        salen = sorted(libres, key=lambda c: (-int(tope[c["vehiculo"]]), c["id"]))[:cuantos]
        lugar = sum(int(tope[c["vehiculo"]]) for c in salen)
        if len(listos) > lugar:
            # Hay más envíos listos que lugar: van el más lejano al depósito y los más cercanos a él
            # (un bloque compacto y lejos); el resto espera. Elegirlos acá y no dentro del cálculo:
            # con más envíos que lugar, PyVRP deja los vehículos a medio llenar.
            lejano = max(listos, key=lambda v: (int(T[0, v[1]]), v[0]["id"]))[1]
            listos = sorted(listos, key=lambda v: (int(T[lejano, v[1]]), v[0]["id"]))[:lugar]
        armados, asignados, _, _ = repartir(listos, salen, salida, tope, False, max(1, segundos * len(listos) / total))
        recorridos += armados
        usados = {r["chofer_id"] for r in armados}
        libres = [c for c in libres if c["id"] not in usados]
        idos = {listos[k - 1][0]["id"] for k in asignados}
        resto = [v for v in resto if v[0]["id"] not in idos]

    if resto and not libres:
        sin_asignar += [{"envio_id": e["id"], "motivo": "SIN_CAPACIDAD"} for e, _, _ in resto]
        resto = []

    if resto:
        if motor.get("modo") == "parejo":
            parejo = max(reglas["carga_objetivo"]["min"], math.ceil(1.1 * len(resto) / len(libres)))
            tope = {v: min(t, parejo) for v, t in tope.items()}
        quedan = max(1, segundos - (time.time() - t0))
        armados, asignados, directo, temprano = repartir(resto, libres, salida_general, tope, True, quedan)
        recorridos += armados
        capacidad_total = sum(int(tope[c["vehiculo"]]) for c in libres)
        for k, (e, _, _) in enumerate(resto, start=1):
            if k in asignados:
                continue
            if max(salida_general + directo[k], temprano[k]) > corte:
                motivo = "NO_LLEGA_AL_CORTE"  # ni saliendo directo del depósito
            elif capacidad_total < len(resto):
                motivo = "SIN_CAPACIDAD"
            else:
                motivo = "NO_LLEGA_AL_CORTE"
            sin_asignar.append({"envio_id": e["id"], "motivo": motivo})

    return {
        "version": "1",
        "fecha": problem["fecha"],
        "motor": {"nombre": NOMBRE, "version": VERSION, "matriz": MATRICES.get(motor.get("matriz", "C"), "hibrida"),
                  "segundos": round(time.time() - t0, 1), "semilla": semilla},
        "recorridos": recorridos,
        "sin_asignar": sin_asignar,
    }
