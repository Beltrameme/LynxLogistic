import { haversineKm, pathKm, planOrder, moveTo, hasCoords, turboOrderError, Pt, CostFn } from "./routeOrder";

// Puntos sobre una misma calle (latitud fija), separados ~1 km.
const linea = (n: number): Pt[] => Array.from({ length: n }, (_, i) => ({ lat: -34.6, lng: -58.5 + i * 0.011 }));

describe("routeOrder", () => {
  test("con costo por calle (mano única): ordena por ese costo y no por la línea recta", () => {
    // En línea recta lo corto es 0,1,2,3; por calle, ir hacia el oeste cuesta
    // 10 veces más: conviene ir primero a la punta oeste y recorrer al este.
    const pts = linea(4);
    const ini = { lat: -34.6, lng: -58.5 + 0.0165 }; // entre pts[1] y pts[2]
    const pos = (n: number | "start" | "end") => (n === "start" ? 1.5 : n === "end" ? 0 : n);
    const cost: CostFn = (a, b) => { const d = pos(b) - pos(a); return d >= 0 ? d : -d * 10; };
    const recta = planOrder(pts, ini);
    const calle = planOrder(pts, ini, null, cost);
    expect(calle.order).toEqual([0, 1, 2, 3]);
    expect(recta.order).not.toEqual(calle.order);
    // total = el costo del orden elegido: 1,5 hacia el oeste (×10) + 3 hacia el este.
    expect(calle.total).toBeCloseTo(15 + 3, 6);
    expect(recta.total).toBeCloseTo(recta.km, 9);
  });

  test("con costo asimétrico, las mejoras locales nunca empeoran el total", () => {
    const pts: Pt[] = Array.from({ length: 40 }, (_, i) => ({ lat: -34.6 + ((i * 37) % 23) * 0.004, lng: -58.45 + ((i * 53) % 29) * 0.004 }));
    const dep = { lat: -34.65, lng: -58.49 };
    const P = (n: number | "start" | "end") => (n === "start" || n === "end" ? dep : pts[n]);
    // Ir hacia el norte cuesta el doble que volver.
    const cost: CostFn = (a, b) => haversineKm(P(a), P(b)) * (P(b).lat > P(a).lat ? 2 : 1);
    const plan = planOrder(pts, dep, dep, cost);
    const path: (number | "start" | "end")[] = ["start", ...plan.order, "end"];
    let total = 0;
    for (let k = 1; k < path.length; k++) total += cost(path[k - 1], path[k]);
    expect(plan.total).toBeCloseTo(total, 6);
    expect(new Set(plan.order).size).toBe(40);
    // Vecino más cercano por el mismo costo, como piso.
    const left = new Set(pts.map((_, i) => i));
    let cur: number | "start" = "start", nn = 0;
    while (left.size) {
      let best = -1;
      left.forEach((i) => { if (best === -1 || cost(cur, i) < cost(cur, best)) best = i; });
      nn += cost(cur, best); left.delete(best); cur = best;
    }
    nn += cost(cur, "end");
    expect(plan.total).toBeLessThanOrEqual(nn + 1e-9);
  });

  test("haversine: un grado de latitud son ~111 km", () => {
    expect(haversineKm({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(111.19, 1);
  });

  test("ordena puntos desordenados sobre una línea, desde el inicio", () => {
    const pts = linea(8);
    const mezcla = [pts[5], pts[1], pts[7], pts[0], pts[3], pts[6], pts[2], pts[4]];
    const plan = planOrder(mezcla, { lat: -34.6, lng: -58.52 });
    expect(plan.order.map((i) => mezcla[i])).toEqual(pts);
    expect(plan.km).toBeCloseTo(pathKm(pts, { lat: -34.6, lng: -58.52 }), 6);
  });

  test("con fin, termina en la punta más cercana al fin", () => {
    const pts = linea(5);
    const ini = { lat: -34.6, lng: -58.5 + 0.022 }; // en el medio (pts[2])
    const fin = { lat: -34.6, lng: -58.3 }; // lejos, del lado de pts[4]
    const plan = planOrder(pts, ini, fin);
    expect(plan.order[plan.order.length - 1]).toBe(4);
  });

  test("nunca empeora el orden del vecino más cercano (circuito volviendo al inicio)", () => {
    // Pseudoaleatorio fijo: una grilla movida.
    const pts: Pt[] = Array.from({ length: 60 }, (_, i) => ({ lat: -34.6 + ((i * 37) % 23) * 0.004, lng: -58.45 + ((i * 53) % 29) * 0.004 }));
    const dep = { lat: -34.65, lng: -58.49 };
    const plan = planOrder(pts, dep, dep);
    expect(new Set(plan.order).size).toBe(60);
    // Lo devuelto tiene que ser mejor que el orden original.
    expect(plan.km).toBeLessThan(pathKm(pts, dep, dep));
  });

  test("las paradas sin coordenadas van al final, en su orden, y se informan", () => {
    const pts = linea(3);
    const items = [null, pts[2], { lat: 0, lng: 0 }, pts[0], undefined, pts[1]];
    const plan = planOrder(items, pts[0]);
    expect(plan.missing).toEqual([0, 2, 4]);
    expect(plan.order).toEqual([3, 5, 1, 0, 2, 4]);
  });

  test("sin paradas ubicadas no rompe", () => {
    expect(planOrder([null, null])).toEqual({ order: [0, 1], missing: [0, 1], km: 0, total: 0 });
    expect(planOrder([])).toEqual({ order: [], missing: [], km: 0, total: 0 });
  });

  test("sin inicio también ordena", () => {
    const pts = linea(6);
    const mezcla = [pts[3], pts[0], pts[5], pts[1], pts[4], pts[2]];
    const plan = planOrder(mezcla);
    const ordenados = plan.order.map((i) => mezcla[i]);
    expect([pts, [...pts].reverse()]).toContainEqual(ordenados);
  });

  test("moveTo corre los demás", () => {
    expect(moveTo(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveTo(["a", "b", "c", "d"], 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveTo(["a", "b"], 1, 9)).toEqual(["a", "b"]);
  });

  test("hasCoords descarta el 0,0 y los nulos", () => {
    expect(hasCoords({ lat: 0, lng: 0 })).toBe(false);
    expect(hasCoords(null)).toBe(false);
    expect(hasCoords({ lat: -34.6, lng: -58.4 })).toBe(true);
  });

  test("hasCoords descarta lo no finito, un solo 0 y lo que cae fuera de la Argentina", () => {
    expect(hasCoords({ lat: NaN, lng: -58.4 })).toBe(false);
    expect(hasCoords({ lat: -34.6, lng: Infinity })).toBe(false);
    expect(hasCoords({ lat: 0, lng: -58.4 })).toBe(false);
    expect(hasCoords({ lat: -34.6, lng: 0 })).toBe(false);
    expect(hasCoords({ lat: -58.4, lng: -34.6 })).toBe(false); // lat y lng invertidas
    expect(hasCoords({ lat: 40.4, lng: -3.7 })).toBe(false); // Madrid
    expect(hasCoords({ lat: -20.9, lng: -58.4 })).toBe(false);
    expect(hasCoords({ lat: -34.6, lng: -52.9 })).toBe(false);
    // Bordes del recuadro: Ushuaia, La Quiaca, Misiones, Cordillera.
    expect(hasCoords({ lat: -54.8, lng: -68.3 })).toBe(true);
    expect(hasCoords({ lat: -22.1, lng: -65.6 })).toBe(true);
    expect(hasCoords({ lat: -26.0, lng: -53.6 })).toBe(true);
    expect(hasCoords({ lat: -56, lng: -74 })).toBe(true);
  });

  test("una parada con coordenadas inválidas va al final, como las que no tienen", () => {
    const pts = linea(2);
    const plan = planOrder([{ lat: -58.4, lng: -34.6 }, pts[1], { lat: NaN, lng: -58.4 }, pts[0]], pts[0]);
    expect(plan.missing).toEqual([0, 2]);
    expect(plan.order).toEqual([3, 1, 0, 2]);
  });

  test("turboOrderError: cada retiro antes que la entrega de su tienda", () => {
    const pick = (id: number) => ({ type: "PICKUP" as const, store_id: id, store_name: `Tienda ${id}` });
    const drop = (...stores: number[]) => ({ type: "DELIVERY" as const, delivery_store_ids: stores });
    expect(turboOrderError([pick(1), drop(1), pick(2), drop(2)])).toBeNull();
    expect(turboOrderError([pick(1), pick(2), drop(2), drop(1)])).toBeNull();
    expect(turboOrderError([drop(1), pick(1)])).toMatch(/retiro en Tienda 1 va antes que su entrega \(parada 1\)/);
    expect(turboOrderError([pick(1), drop(1, 2), pick(2)])).toMatch(/Tienda 2.*parada 2/);
    // Sin retiro de esa tienda en el recorrido (ya venía colectado): no se ata.
    expect(turboOrderError([drop(9), pick(1), drop(1)])).toBeNull();
    // Un Dropoff (sin tienda) no cuenta como retiro de nadie.
    expect(turboOrderError([{ type: "PICKUP", store_id: null }, drop(3)])).toBeNull();
  });
});
