"""Pruebas del motor sin Valhalla (matriz por línea recta). Correr desde motor/:  python -m unittest discover tests"""
import json
import threading
import time
import unittest
import urllib.request
from http.server import ThreadingHTTPServer

from lynx_motor import esquemas, matriz, servicio
from lynx_motor.resolver import puntos_y_zonas, resolver

DEP = {"id": "larrazabal", "lat": -34.658932, "lng": -58.493823}


def formulario(n=30, choferes=3, **reglas):
    r = {"corte": "21:00", "salidas": [{"ola": "general", "hora": "15:30"}, {"ola": "caba", "hora": "16:30", "zonas": ["CABA"]}],
         "minutos_por_parada": 4, "capacidad": {"moto": 40, "auto": 40, "utilitario": 40, "utilitario++": 40},
         "carga_objetivo": {"min": 25, "max": 40}, "recorrido_abierto": True, "factor_transito": 1, "objetivo_cumplimiento": 0.95,
         "supuestos": [], "motor": {"modo": "eficiente", "matriz": "C"}}
    r.update(reglas)
    envios = [{"id": f"e{i}", "lat": round(-34.60 - 0.004 * (i % 10), 6), "lng": round(-58.45 - 0.004 * (i // 10), 6),
               "zona": "CABA" if i % 2 else "Oeste", "cp": "1407", "bultos": 1} for i in range(n)]
    ch = [{"id": f"c{i}", "tipo": "chofer", "vehiculo": "auto", "deposito_id": "larrazabal"} for i in range(choferes)]
    return {"version": "1", "fecha": "2026-12-02", "deposito": DEP, "reglas": r, "envios": envios, "choferes": ch}


def plan(problem, segundos=2):
    puntos, zonas = puntos_y_zonas(problem)
    T, D = matriz.recta(puntos)
    return resolver(problem, T, D, puntos, zonas, segundos=segundos)


class Motor(unittest.TestCase):
    def revisar(self, problem, sol):
        self.assertEqual(esquemas.errores_respuesta(sol), [])
        vistos = [p["envio_id"] for r in sol["recorridos"] for p in r["paradas"]] + [s["envio_id"] for s in sol["sin_asignar"]]
        self.assertEqual(sorted(vistos), sorted(e["id"] for e in problem["envios"]), "cada envío aparece exactamente una vez")
        self.assertEqual(len({r["chofer_id"] for r in sol["recorridos"]}), len(sol["recorridos"]), "un recorrido por chofer")

    def test_formulario_de_prueba_valido(self):
        self.assertEqual(esquemas.errores_formulario(formulario()), [])

    def test_asigna_todo_respeta_tope_corte_y_ola_de_caba(self):
        p = formulario(n=60, choferes=3, capacidad={"moto": 25, "auto": 25, "utilitario": 25, "utilitario++": 25})
        sol = plan(p)
        self.revisar(p, sol)
        self.assertEqual(sol["sin_asignar"], [])
        zona = {e["id"]: e["zona"] for e in p["envios"]}
        for r in sol["recorridos"]:
            self.assertLessEqual(len(r["paradas"]), 25)
            self.assertEqual(r["salida"], "15:30")
            for x in r["paradas"]:
                self.assertLessEqual(x["llegada"], "21:00")
                if zona[x["envio_id"]] == "CABA":
                    self.assertGreaterEqual(x["llegada"], "16:30")

    def test_salida_anticipada_lleva_solo_lo_ya_ingresado(self):
        salidas = [{"ola": "mediodía", "hora": "12:30", "anticipada": True}, {"ola": "general", "hora": "15:30"},
                   {"ola": "caba", "hora": "16:30", "zonas": ["CABA"]}]
        p = formulario(n=60, choferes=3, salidas=salidas, carga_objetivo={"min": 25, "max": 40})
        for i, e in enumerate(p["envios"]):  # 30 colectados a la mañana, 1 a las 12:25 (tarde para las 12:30), el resto después
            e["ingreso"] = "2026-12-02T10:00:00" if i < 30 else "2026-12-02T12:25:00" if i == 30 else "2026-12-02T14:00:00"
        self.assertEqual(esquemas.errores_formulario(p), [])
        sol = plan(p)
        self.revisar(p, sol)
        self.assertEqual(sol["sin_asignar"], [])
        temprano = {f"e{i}" for i in range(30)}
        zona = {e["id"]: e["zona"] for e in p["envios"]}
        antes = [r for r in sol["recorridos"] if r["salida"] == "12:30"]
        self.assertEqual(len(antes), 1)  # 30 listos, carga mínima 25: alcanza para un solo recorrido
        self.assertEqual({x["envio_id"] for x in antes[0]["paradas"]}, temprano)
        self.assertTrue(all("12:30" <= x["llegada"] < "15:30" for x in antes[0]["paradas"]))  # tampoco espera la ola de CABA
        self.assertTrue(any(zona[x["envio_id"]] == "CABA" for x in antes[0]["paradas"]))
        for r in sol["recorridos"]:
            if r["salida"] != "12:30":
                self.assertEqual(r["salida"], "15:30")
                self.assertTrue(all(x["envio_id"] not in temprano for x in r["paradas"]))

    def test_salida_anticipada_con_mas_envios_que_lugar_llena_el_vehiculo(self):
        salidas = [{"ola": "mediodía", "hora": "12:30", "anticipada": True}, {"ola": "general", "hora": "15:30"}]
        p = formulario(n=120, choferes=6, salidas=salidas)
        for i, e in enumerate(p["envios"]):  # 42 listos, alcanza para un chofer (carga mínima 25) con tope 40
            e["ingreso"] = "2026-12-02T11:00:00" if i < 42 else None
            e["zona"] = "Oeste"
        sol = plan(p, segundos=4)
        self.revisar(p, sol)
        antes = [r for r in sol["recorridos"] if r["salida"] == "12:30"]
        self.assertEqual([len(r["paradas"]) for r in antes], [40])
        self.assertTrue(all(int(x["envio_id"][1:]) < 42 for x in antes[0]["paradas"]))
        self.assertEqual(sol["sin_asignar"], [])

    def test_salida_anticipada_con_pocos_envios_no_se_usa(self):
        salidas = [{"ola": "mañana", "hora": "09:30", "anticipada": True}, {"ola": "general", "hora": "15:30"}]
        p = formulario(n=30, choferes=2, salidas=salidas)
        for i, e in enumerate(p["envios"]):  # 10 quedaron del día anterior: no alcanza para un recorrido de 25
            e["ingreso"] = "2026-12-01T19:00:00" if i < 10 else None
            e["zona"] = "Oeste"
        sol = plan(p)
        self.revisar(p, sol)
        self.assertEqual({r["salida"] for r in sol["recorridos"]}, {"15:30"})
        self.assertEqual(sol["sin_asignar"], [])
        # Con carga mínima 10 sí sale uno a las 09:30, con esos diez.
        p["reglas"]["carga_objetivo"] = {"min": 10, "max": 40}
        sol = plan(p)
        self.revisar(p, sol)
        antes = [r for r in sol["recorridos"] if r["salida"] == "09:30"]
        self.assertEqual([sorted(x["envio_id"] for x in r["paradas"]) for r in antes], [sorted(f"e{i}" for i in range(10))])

    def test_sin_coordenadas_y_sin_capacidad_quedan_sin_asignar_con_motivo(self):
        p = formulario(n=30, choferes=1, capacidad={"moto": 10, "auto": 10, "utilitario": 10, "utilitario++": 10})
        p["envios"][0]["lat"] = p["envios"][0]["lng"] = None
        sol = plan(p)
        self.revisar(p, sol)
        motivos = {s["envio_id"]: s["motivo"] for s in sol["sin_asignar"]}
        self.assertEqual(motivos["e0"], "SIN_COORDENADAS")
        self.assertEqual(sum(1 for m in motivos.values() if m == "SIN_CAPACIDAD"), 19)

    def test_lo_que_no_llega_antes_del_corte_no_se_asigna(self):
        p = formulario(n=5, choferes=1)
        p["envios"].append({"id": "lejos", "lat": -38.0, "lng": -57.55, "zona": None, "cp": "7600", "bultos": 1})  # Mar del Plata
        sol = plan(p)
        self.revisar(p, sol)
        self.assertEqual(sol["sin_asignar"], [{"envio_id": "lejos", "motivo": "NO_LLEGA_AL_CORTE"}])

    def test_sin_choferes(self):
        p = formulario(n=3, choferes=0)
        sol = plan(p)
        self.revisar(p, sol)
        self.assertEqual({s["motivo"] for s in sol["sin_asignar"]}, {"SIN_CHOFERES"})

    def test_modo_parejo_reparte_entre_mas_choferes(self):
        p = formulario(n=60, choferes=4)
        eficiente = plan(p)
        p["reglas"]["motor"]["modo"] = "parejo"
        parejo = plan(p)
        self.revisar(p, parejo)
        self.assertEqual(len(eficiente["recorridos"]), 2)
        self.assertGreater(len(parejo["recorridos"]), 2)
        self.assertLessEqual(max(len(r["paradas"]) for r in parejo["recorridos"]), 25)

    def test_sublogistica_se_lleva_su_parte_del_territorio_sin_tope(self):
        p = formulario(n=60, choferes=2, capacidad={"moto": 20, "auto": 20, "utilitario": 20, "utilitario++": 20})
        for i, e in enumerate(p["envios"]):
            e["grupo"] = "PILAR" if i < 40 else "MORON"
        sub = lambda cid, territorio: {"id": cid, "tipo": "sublogistica", "vehiculo": "utilitario", "deposito_id": "larrazabal", "territorio": territorio}
        p["choferes"] += [sub("s1", {"PILAR": 0.75}), sub("s2", {"PILAR": 0.25}), sub("s3", {})]
        self.assertEqual(esquemas.errores_formulario(p), [])
        sol = plan(p)
        self.revisar(p, sol)
        cuantos = {r["chofer_id"]: len(r["paradas"]) for r in sol["recorridos"]}
        self.assertEqual((cuantos["s1"], cuantos["s2"]), (30, 10))  # 30 > tope 20: la sublogística no tiene tope
        self.assertNotIn("s3", cuantos)
        self.assertEqual(sol["sin_asignar"], [])
        grupo = {e["id"]: e["grupo"] for e in p["envios"]}
        de_choferes = [x["envio_id"] for r in sol["recorridos"] if r["chofer_id"].startswith("c") for x in r["paradas"]]
        self.assertEqual({grupo[i] for i in de_choferes}, {"MORON"})

    def test_la_parte_que_la_sublogistica_no_pide_la_reparten_los_choferes(self):
        p = formulario(n=20, choferes=1)
        for e in p["envios"]:
            e["grupo"] = "LA PLATA"
        p["choferes"].append({"id": "s1", "tipo": "sublogistica", "vehiculo": "utilitario", "deposito_id": "larrazabal", "territorio": {"LA PLATA": 0.65}})
        sol = plan(p)
        self.revisar(p, sol)
        self.assertEqual({r["chofer_id"]: len(r["paradas"]) for r in sol["recorridos"]}, {"s1": 13, "c0": 7})

    def test_cruce_de_grupo_junta_los_grupos(self):
        p = formulario(n=40, choferes=2, capacidad={"moto": 20, "auto": 20, "utilitario": 20, "utilitario++": 20})
        for i, e in enumerate(p["envios"]):
            e["zona"], e["grupo"] = "Oeste", "A" if i % 2 else "B"  # mezclados en el mapa
        self.assertEqual(esquemas.errores_formulario(p), [])
        grupo = {e["id"]: e["grupo"] for e in p["envios"]}
        mezcla = lambda sol: sum(len({grupo[x["envio_id"]] for x in r["paradas"]}) for r in sol["recorridos"])
        libre = plan(p)
        p["reglas"]["motor"]["minutos_por_cruce_de_grupo"] = 30
        junto = plan(p)
        self.revisar(p, junto)
        self.assertEqual(mezcla(libre), 4)
        self.assertEqual(mezcla(junto), 2)


class Servicio(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import os
        os.environ["MOTOR_MATRIZ"] = "recta"
        servicio.TOKEN = "secreto-de-prueba"
        threading.Thread(target=servicio.trabajar, daemon=True).start()
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), servicio.Pedido)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.url = f"http://127.0.0.1:{cls.srv.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def pedir(self, metodo, ruta, cuerpo=None, token="secreto-de-prueba"):
        req = urllib.request.Request(self.url + ruta, method=metodo, data=json.dumps(cuerpo).encode() if cuerpo is not None else None)
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_salud_sin_token_y_planes_con_token(self):
        self.assertEqual(self.pedir("GET", "/salud", token=None)[0], 200)
        self.assertEqual(self.pedir("POST", "/planes", {"problem": formulario()}, token=None)[0], 401)
        self.assertEqual(self.pedir("POST", "/planes", {"problem": formulario()}, token="otro")[0], 401)

    def test_formulario_invalido_da_422_con_detalle(self):
        p = formulario()
        del p["reglas"]["corte"]
        codigo, r = self.pedir("POST", "/planes", {"problem": p})
        self.assertEqual(codigo, 422)
        self.assertTrue(any("corte" in d for d in r["detalle"]))

    def test_pedir_un_plan_y_retirarlo(self):
        p = formulario(n=20, choferes=2)
        codigo, r = self.pedir("POST", "/planes", {"problem": p, "segundos": 1})
        self.assertEqual(codigo, 202)
        for _ in range(100):
            codigo, plan = self.pedir("GET", f"/planes/{r['id']}")
            if plan["estado"] in ("listo", "error"):
                break
            time.sleep(0.1)
        self.assertEqual(plan["estado"], "listo", plan.get("error"))
        self.assertEqual(sum(len(x["paradas"]) for x in plan["solution"]["recorridos"]), 20)
        self.assertEqual(self.pedir("GET", "/planes/noexiste")[0], 404)


if __name__ == "__main__":
    unittest.main()
