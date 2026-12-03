"""Matrices de tiempos (s) y distancias (m) entre los puntos de un día.

Tres orígenes, todos con la misma salida (T, D como enteros n×n):
  · Valhalla: «completa» (todos contra todos) o «hibrida» (real dentro de
    cada zona y con sus vecinas; el resto, línea recta × 1,3 a la velocidad
    típica del día). La híbrida es la opción C de la comparación de noviembre.
  · Guardada: un día exportado (puntos.json + T.bin + D.bin), para pruebas.
  · Línea recta: sin Valhalla, para pruebas chicas.
"""
import hashlib
import json
import math
import os
import time
from concurrent.futures import ThreadPoolExecutor

import numpy as np

BLOQUE = 200
FACTOR_RECTA = 1.3
VEL_SIN_RUTA = 25 / 3.6  # m/s para pares que Valhalla no puede unir (calles cortadas)

# Zonas que se tocan: entre ellas la matriz híbrida pide tiempos reales.
VECINAS = json.load(open(os.path.join(os.path.dirname(__file__), "vecinas.json"), encoding="utf-8"))


def hav(a, b):
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 12742000 * math.asin(math.sqrt(h))


def _reparar(T, D, puntos):
    """Pares sin ruta (-1): línea recta × 1,3 a 25 km/h. Diagonal en cero."""
    for i, j in zip(*np.nonzero((T < 0) | (D < 0))):
        d = hav(puntos[i], puntos[j]) * FACTOR_RECTA
        D[i, j] = int(d)
        T[i, j] = int(d / VEL_SIN_RUTA)
    np.fill_diagonal(T, 0)
    np.fill_diagonal(D, 0)
    return T, D


def recta(puntos, kmh=30):
    """Matriz por línea recta × 1,3. Solo para pruebas."""
    n = len(puntos)
    D = np.zeros((n, n), dtype=np.int64)
    for i in range(n):
        for j in range(n):
            if i != j:
                D[i, j] = int(hav(puntos[i], puntos[j]) * FACTOR_RECTA)
    T = (D / (kmh / 3.6)).astype(np.int64)
    return T, D


def guardada(carpeta, puntos):
    """Matriz de un día exportado; la reordena según `puntos`."""
    base = [tuple(p) for p in json.load(open(os.path.join(carpeta, "puntos.json")))["puntos"]]
    n = len(base)
    pos = {(round(a, 6), round(b, 6)): i for i, (a, b) in enumerate(base)}
    idx = np.array([pos[(round(a, 6), round(b, 6))] for a, b in puntos])
    leer = lambda f: np.fromfile(os.path.join(carpeta, f), dtype=np.int32).reshape(n, n).astype(np.int64)
    return leer("T.bin")[np.ix_(idx, idx)].copy(), leer("D.bin")[np.ix_(idx, idx)].copy()


class Valhalla:
    def __init__(self, url, cache=None, hilos=3, avisar=None):
        self.url, self.cache, self.hilos = url.rstrip("/"), cache, hilos
        self.avisar = avisar or (lambda *_: None)

    def _bloque(self, args):
        import requests
        src, dst = args
        body = {"sources": [{"lat": a, "lon": b} for a, b in src], "targets": [{"lat": a, "lon": b} for a, b in dst], "costing": "auto"}
        for _ in range(3):
            try:
                r = requests.post(self.url + "/sources_to_targets", json=body, timeout=1800)
                r.raise_for_status()
                m = r.json()["sources_to_targets"]
                T = np.array([[c["time"] if c["time"] is not None else -1 for c in f] for f in m], dtype=np.int64)
                D = np.array([[int(c["distance"] * 1000) if c["distance"] is not None else -1 for c in f] for f in m], dtype=np.int64)
                return T, D
            except Exception as e:  # reintenta: Valhalla corta de a ratos con matrices grandes
                err = e
                time.sleep(5)
        raise RuntimeError(f"Valhalla no respondió: {err}")

    def _pedir(self, puntos, filas, cols):
        T = np.full((len(filas), len(cols)), -1, dtype=np.int64)
        D = T.copy()
        tareas, pos = [], []
        for i in range(0, len(filas), BLOQUE):
            for j in range(0, len(cols), BLOQUE):
                tareas.append(([puntos[k] for k in filas[i:i + BLOQUE]], [puntos[k] for k in cols[j:j + BLOQUE]]))
                pos.append((i, j))
        with ThreadPoolExecutor(self.hilos) as ex:
            for hechos, ((i, j), (t, d)) in enumerate(zip(pos, ex.map(self._bloque, tareas)), start=1):
                T[i:i + t.shape[0], j:j + t.shape[1]] = t
                D[i:i + d.shape[0], j:j + d.shape[1]] = d
                self.avisar(hechos, len(tareas))
        return T, D

    def matriz(self, puntos, zonas, tipo):
        """tipo: «completa» o «hibrida». zonas[i] = zona del punto i (la del depósito no importa)."""
        clave = hashlib.sha1(json.dumps([tipo, [[round(a, 6), round(b, 6)] for a, b in puntos], zonas]).encode()).hexdigest()[:20]
        archivo = os.path.join(self.cache, f"{tipo}-{clave}.npz") if self.cache else None
        if archivo and os.path.exists(archivo):
            z = np.load(archivo)
            return z["T"], z["D"]
        n = len(puntos)
        todos = list(range(n))
        if tipo == "completa":
            T, D = self._pedir(puntos, todos, todos)
        else:
            T = np.full((n, n), -1, dtype=np.int64)
            D = T.copy()
            real = np.zeros((n, n), bool)
            por_zona = {}
            for k, z in enumerate(zonas):
                if k:
                    por_zona.setdefault(z, []).append(k)
            for z, filas in por_zona.items():
                cols = sorted(set(filas).union(*[por_zona.get(v, []) for v in VECINAS.get(z, [])]) | {0})
                t, d = self._pedir(puntos, filas, cols)
                T[np.ix_(filas, cols)] = t
                D[np.ix_(filas, cols)] = d
                real[np.ix_(filas, cols)] = True
            t, d = self._pedir(puntos, [0], todos)  # del depósito a todos: real
            T[0, :], D[0, :], real[0, :] = t[0], d[0], True
            largos = real & (T > 0) & (D > 5000)
            v = float(np.median(D[largos] / T[largos])) if largos.any() else 30 / 3.6
            for i, j in zip(*np.nonzero(~real)):
                d = hav(puntos[i], puntos[j]) * FACTOR_RECTA
                D[i, j] = int(d)
                T[i, j] = int(d / v)
        T, D = _reparar(T, D, puntos)
        if archivo:
            os.makedirs(self.cache, exist_ok=True)
            np.savez_compressed(archivo, T=T, D=D)
        return T, D
