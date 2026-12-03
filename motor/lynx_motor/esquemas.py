"""Valida contra los mismos archivos de esquema que usa el backend (server/current/planning/schema)."""
import json
import os

from jsonschema import Draft202012Validator

_AQUI = os.path.dirname(__file__)
CARPETA = os.environ.get("MOTOR_ESQUEMAS") or next(
    (c for c in (os.path.join(_AQUI, "..", "esquemas"), os.path.join(_AQUI, "..", "..", "server", "current", "planning", "schema"))
     if os.path.isdir(c)), None)
_cache = {}


def _validador(nombre):
    if nombre not in _cache:
        if not CARPETA:
            raise RuntimeError("No encuentro los esquemas (variable MOTOR_ESQUEMAS)")
        with open(os.path.join(CARPETA, nombre), encoding="utf-8") as f:
            _cache[nombre] = Draft202012Validator(json.load(f))
    return _cache[nombre]


def errores(nombre, dato, maximo=20):
    """Lista de textos «ruta: problema»; vacía si está bien."""
    return [f"{'/'.join(str(p) for p in e.absolute_path) or '(raíz)'}: {e.message}"
            for e in list(_validador(nombre).iter_errors(dato))[:maximo]]


def errores_formulario(problem):
    return errores("planning-problem.v1.json", problem)


def errores_respuesta(solution):
    return errores("planning-solution.v1.json", solution)
