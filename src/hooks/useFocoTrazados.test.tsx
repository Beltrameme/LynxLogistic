// Trazados del chofer en foco: no se cruzan entre choferes y una falla no
// queda guardada.
import { act, renderHook, waitFor } from "@testing-library/react";
import { useFocoTrazados } from "./useFocoTrazados";
import { authFetch } from "../lib/authFetch";
import type { MapStop } from "../lib/mapLayers";

jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const parada = (id: number, driver: number, lng: number): MapStop => ({
  id, route_id: driver * 10, route_type: "DELIVERY", route_status: "IN_PROGRESS", sequence: id, type: "DELIVERY", status: "PENDING", state: "PENDING",
  driver_id: driver, driver_name: null, driver_username: null, label: null, address: null, latitude: -34.6, longitude: lng, packages: 1, problems: 0,
});
const DE_A = [parada(1, 7, -58.4), parada(2, 7, -58.41)];
const DE_B = [parada(3, 8, -58.5), parada(4, 8, -58.51)];
const ok = (body: any) => ({ ok: true, status: 200, json: async () => body }) as any;
const SHAPE = { ok: true, shapes: ["_p~iF~ps|U_ulLnnqC"], km: 12.5 };

beforeEach(() => mockAuthFetch.mockReset());

test("al pasar de un chofer a otro, no queda el trazado del anterior mientras llega el nuevo", async () => {
  let resolverB: (r: any) => void = () => {};
  mockAuthFetch.mockImplementationOnce(async () => ok(SHAPE)).mockImplementationOnce(() => new Promise((r) => { resolverB = r; }));
  const { result, rerender } = renderHook(({ foco, paradas }) => useFocoTrazados(foco, paradas, "tok"), { initialProps: { foco: 7, paradas: DE_A } });
  await waitFor(() => expect(result.current[70]?.straight).toBe(false));

  rerender({ foco: 8, paradas: DE_B });
  expect(result.current).toEqual({});
  await act(async () => { resolverB(ok(SHAPE)); });
  await waitFor(() => expect(Object.keys(result.current)).toEqual(["80"]));
});

test("una falla del trazado no queda guardada: al volver, se pide de nuevo", async () => {
  mockAuthFetch
    .mockImplementationOnce(async () => ({ ok: false, status: 502, json: async () => ({ ok: false, error: "Valhalla no responde" }) }) as any)
    .mockImplementation(async () => ok(SHAPE));
  const { result, rerender } = renderHook(({ foco, paradas }) => useFocoTrazados(foco, paradas, "tok"), { initialProps: { foco: 7 as number | null, paradas: DE_A } });
  await waitFor(() => expect(result.current[70]?.straight).toBe(true));

  rerender({ foco: null, paradas: [] });
  expect(result.current).toEqual({});
  rerender({ foco: 7, paradas: DE_A });
  await waitFor(() => expect(result.current[70]?.straight).toBe(false));
  expect(mockAuthFetch).toHaveBeenCalledTimes(2);

  // Lo que salió bien sí se guarda: volver otra vez no lo pide.
  rerender({ foco: null, paradas: [] });
  rerender({ foco: 7, paradas: [...DE_A] });
  await waitFor(() => expect(result.current[70]?.straight).toBe(false));
  expect(mockAuthFetch).toHaveBeenCalledTimes(2);
});
