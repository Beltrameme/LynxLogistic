"""Corre un formulario desde la línea de comandos (pruebas y corridas a mano).

  python -m lynx_motor.cli problem.json [--segundos 300] [--matriz-guardada CARPETA | --recta]

Sin opciones de matriz usa Valhalla (variables VALHALLA_URL y MOTOR_CACHE).
Escribe la respuesta por la salida estándar.
"""
import argparse
import json
import os
import sys

from . import matriz
from .resolver import MATRICES, puntos_y_zonas, resolver


def main():
    a = argparse.ArgumentParser()
    a.add_argument("problem")
    a.add_argument("--segundos", type=int, default=300)
    a.add_argument("--matriz-guardada")
    a.add_argument("--recta", action="store_true")
    a.add_argument("--modo")
    a.add_argument("--cruce", type=float)
    o = a.parse_args()
    problem = json.load(open(o.problem, encoding="utf-8"))
    m = problem["reglas"].setdefault("motor", {"modo": "eficiente", "matriz": "C"})
    if o.modo:
        m["modo"] = o.modo
    if o.cruce is not None:
        m["minutos_por_cruce_de_grupo"] = o.cruce
    puntos, zonas = puntos_y_zonas(problem)
    if o.matriz_guardada:
        T, D = matriz.guardada(o.matriz_guardada, puntos)
    elif o.recta:
        T, D = matriz.recta(puntos)
    else:
        v = matriz.Valhalla(os.environ.get("VALHALLA_URL", "http://127.0.0.1:8170"), cache=os.environ.get("MOTOR_CACHE"))
        T, D = v.matriz(puntos, zonas, MATRICES.get(m.get("matriz", "C"), "hibrida"))
    solution = resolver(problem, T, D, puntos, zonas, segundos=o.segundos)
    if o.matriz_guardada or o.recta:  # no salió de Valhalla con el tipo pedido
        solution["motor"]["matriz"] = "completa" if o.matriz_guardada else None
    json.dump(solution, sys.stdout, ensure_ascii=False)


if __name__ == "__main__":
    main()
