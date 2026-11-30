import { snapTo, ringSegments, moveVertex, insertMidpoint, removeVertex, midpoints, boundsOf, SnapVertex, Ring } from "./polygonEditing";

const v = (x: number, y: number, lat: number, lng: number): SnapVertex => ({ x, y, lat, lng });

describe("imán", () => {
  const square = [v(0, 0, -41.1, -71.3), v(100, 0, -41.1, -71.2), v(100, 100, -41.2, -71.2), v(0, 100, -41.2, -71.3)];

  it("copia el vértice exacto si está cerca, el más cercano", () => {
    expect(snapTo({ x: 5, y: 4 }, square, ringSegments(square))).toEqual([-41.1, -71.3]);
    expect(snapTo({ x: 97, y: 99 }, square, ringSegments(square))).toEqual([-41.2, -71.2]);
  });

  it("si no hay vértice cerca, se pega al lado con la misma fracción en lat/lng", () => {
    const p = snapTo({ x: 25, y: 6 }, square, ringSegments(square));
    expect(p).not.toBeNull();
    expect(p![0]).toBeCloseTo(-41.1, 12);
    expect(p![1]).toBeCloseTo(-71.275, 12);
  });

  it("lejos de todo no toca nada", () => {
    expect(snapTo({ x: 50, y: 50 }, square, ringSegments(square))).toBeNull();
    expect(snapTo({ x: 5, y: 4 }, [], [])).toBeNull();
  });
});

describe("edición de un anillo", () => {
  const ring: Ring = [[0, 0], [0, 2], [2, 2], [2, 0]];

  it("mueve, agrega en el medio de un lado y saca vértices sin bajar de 3", () => {
    expect(moveVertex(ring, 1, [0, 3])).toEqual([[0, 0], [0, 3], [2, 2], [2, 0]]);
    expect(insertMidpoint(ring, 3)).toEqual([[0, 0], [0, 2], [2, 2], [2, 0], [1, 0]]);
    expect(insertMidpoint(ring, 0)).toEqual([[0, 0], [0, 1], [0, 2], [2, 2], [2, 0]]);
    const tri = removeVertex(ring, 0);
    expect(tri).toEqual([[0, 2], [2, 2], [2, 0]]);
    expect(removeVertex(tri, 0)).toBe(tri);
    expect(ring).toEqual([[0, 0], [0, 2], [2, 2], [2, 0]]);
  });

  it("los puntos del medio incluyen el lado que cierra", () => {
    expect(midpoints(ring)).toEqual([[0, 1], [1, 2], [2, 1], [1, 0]]);
  });

  it("encuadre: polígonos y puntos, o null si no hay nada", () => {
    expect(boundsOf([ring], [{ lat: -1, lng: 5 }])).toEqual([[-1, 0], [2, 5]]);
    expect(boundsOf([])).toBeNull();
  });

  it("encuadre: con muchas entregas, las sueltas lejanas no alejan el mapa", () => {
    const city = Array.from({ length: 40 }, (_, i) => ({ lat: -41.1 - i * 0.001, lng: -71.3 - i * 0.001 }));
    const b = boundsOf([], [...city, { lat: -24.8, lng: -65.4 }, { lat: -54.8, lng: -68.3 }])!;
    expect(b[0][0]).toBeGreaterThan(-41.2);
    expect(b[1][0]).toBeLessThan(-41.0);
  });
});
