// Zonas con polígonos: la lista muestra cuántos tiene cada zona y al guardar
// la zona viajan los polígonos y los choferes junto con los CP (el mapa no se
// carga en jsdom: Leaflet viene del CDN); la Configuración guarda lo elegido.
// Mismo patrón de mocks que ShelvesPage.test.tsx.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ZonesPage from "./ZonesPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const RING = [[-41.15, -71.35], [-41.15, -71.3], [-41.1, -71.3], [-41.1, -71.35]];
const ZONE = {
  id: 7, name: "Bariloche Oeste", description: null, codes: ["8400"], polygons: [RING], drivers: [{ driver_id: 3 }],
  links: { shelves: [{ shelf_id: 3, code: "OESTE", name: "Oeste" }], tariffs: [] },
};

const respond = (body: unknown) => ({ ok: true, json: async () => body }) as any;
const SETTINGS = { store_tariffs: false, driver_tariffs: false, intake_pricing: "postal_code", settlement_pricing: "postal_code", driver_mode: "off", driver_link: "zone", updated_by: null, updated_at: null };

beforeEach(() => {
  mockUseAuth.mockReturnValue({ token: "t" } as any);
  mockAuthFetch.mockReset();
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    if (path === "/v2/zones" && (init.method ?? "GET") === "GET") {
      return respond({ ok: true, zones: [{ id: 7, name: "Bariloche Oeste", description: null, updated_at: null, codes_count: 1, polygons_count: 1, shelves_count: 1, tariffs_count: 0 }] });
    }
    if (path === "/v2/zones/polygons") return respond({ ok: true, polygons: [{ zone_id: 7, name: "Bariloche Oeste", ring: RING, shelves: [] }, { zone_id: 8, name: "Centro", ring: RING, shelves: [{ code: "CENTRO", warehouse: "Dropoff Bariloche" }] }] });
    if (path === "/v2/zones/map-points") return respond({ ok: true, points: [{ lat: "-41.12", lng: "-71.32", cp: "8400" }] });
    if (path === "/v2/routes/drivers") return respond({ ok: true, drivers: [{ id: 3, username: "ana", first_name: "Ana", last_name: null }, { id: 4, username: "beto", first_name: "Beto", last_name: null }] });
    if (path === "/v2/zones/settings" && init.method === "PUT") return respond({ ok: true, settings: { ...SETTINGS, ...JSON.parse(init.body), updated_by: "nico", updated_at: "2026-10-13T12:00:00Z" } });
    if (path === "/v2/zones/settings") return respond({ ok: true, settings: SETTINGS });
    if (path === "/v2/zones/7" && init.method === "PUT") return respond({ ok: true, zone: ZONE, unknown: [], empty_ranges: [], synced: [] });
    if (path === "/v2/zones/7") return respond({ ok: true, zone: ZONE });
    throw new Error(`ruta inesperada ${path}`);
  });
});

test("la lista muestra la cantidad de polígonos y al guardar viajan con los CP", async () => {
  render(<ZonesPage />);
  expect(await screen.findByText("Bariloche Oeste")).toBeInTheDocument();
  expect(screen.getByText("Polígonos")).toBeInTheDocument();

  fireEvent.click(screen.getByText("Editar"));
  expect(await screen.findByText("Polígonos (opcional)")).toBeInTheDocument();
  // la otra zona aparece listada con su estantería; la propia no
  expect(await screen.findByText(/Centro → CENTRO \(Dropoff Bariloche\)/)).toBeInTheDocument();
  expect(screen.getByText(/1 polígono en esta zona/)).toBeInTheDocument();

  fireEvent.click(screen.getByText("Guardar zona"));
  await waitFor(() => expect(mockAuthFetch.mock.calls.some(([p, i]: any) => p === "/v2/zones/7" && i?.method === "PUT")).toBe(true));
  const [, init] = mockAuthFetch.mock.calls.find(([p, i]: any) => p === "/v2/zones/7" && i?.method === "PUT") as any;
  const body = JSON.parse(init.body);
  expect(body.polygons).toEqual([RING]);
  expect(body.codes).toBe("8400");
  expect(body.driver_ids).toEqual([3]);
  expect(await screen.findByText(/y 1 polígono/)).toBeInTheDocument();
});

test("choferes habituales: se ven los de la zona y se agrega otro antes de guardar", async () => {
  render(<ZonesPage />);
  fireEvent.click(await screen.findByText("Editar"));
  expect(await screen.findByText("Choferes habituales (opcional)")).toBeInTheDocument();
  expect(await screen.findByRole("button", { name: "Sacar a Ana" })).toBeInTheDocument();
  fireEvent.change(document.getElementById("zone-drivers") as HTMLSelectElement, { target: { value: "4" } });
  fireEvent.click(screen.getByText("Guardar zona"));
  await waitFor(() => expect(mockAuthFetch.mock.calls.some(([p, i]: any) => p === "/v2/zones/7" && i?.method === "PUT")).toBe(true));
  const [, init] = mockAuthFetch.mock.calls.find(([p, i]: any) => p === "/v2/zones/7" && i?.method === "PUT") as any;
  expect(JSON.parse(init.body).driver_ids).toEqual([3, 4]);
});

test("configuración: arranca como antes, lo que depende de otra opción se habilita al prenderla y se guarda", async () => {
  render(<ZonesPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Configuración" }));
  const porPoligono = await screen.findAllByLabelText(/^Por polígono/);
  expect(porPoligono).toHaveLength(2);
  porPoligono.forEach((r) => expect(r).toBeDisabled());
  expect(screen.getByLabelText("Apagado")).toBeChecked();

  fireEvent.click(screen.getByLabelText(/Tarifas de tiendas/));
  fireEvent.click(screen.getAllByLabelText(/^Por polígono/)[0]);
  fireEvent.click(screen.getByLabelText(/^Sugerir y armar borradores/));
  fireEvent.click(screen.getByLabelText(/^Zona primero/));
  fireEvent.click(screen.getByText("Guardar configuración"));

  await waitFor(() => expect(mockAuthFetch.mock.calls.some(([p, i]: any) => p === "/v2/zones/settings" && i?.method === "PUT")).toBe(true));
  const [, init] = mockAuthFetch.mock.calls.find(([p, i]: any) => p === "/v2/zones/settings" && i?.method === "PUT") as any;
  expect(JSON.parse(init.body)).toEqual({
    store_tariffs: true, driver_tariffs: false, intake_pricing: "polygon", settlement_pricing: "postal_code",
    driver_mode: "drafts", driver_link: "zone_first",
  });
  expect(await screen.findByText("Configuración guardada")).toBeInTheDocument();
  expect(screen.getByText(/nico/)).toBeInTheDocument();
});

test("cerrar la zona con cambios sin guardar pregunta; sin cambios, cierra directo; un arrastre que termina en el fondo no cierra", async () => {
  const confirm = jest.spyOn(window, "confirm").mockReturnValue(false);
  render(<ZonesPage />);
  fireEvent.click(await screen.findByText("Editar"));
  expect(await screen.findByText("Polígonos (opcional)")).toBeInTheDocument();

  // un arrastre que empieza adentro y suelta en el fondo: no cierra ni pregunta
  const backdrop = screen.getByTestId("modal-backdrop");
  fireEvent.mouseDown(screen.getByText("Polígonos (opcional)"));
  fireEvent.click(backdrop);
  expect(confirm).not.toHaveBeenCalled();
  expect(screen.getByText("Polígonos (opcional)")).toBeInTheDocument();

  // con un cambio: pregunta y, si dice que no, sigue abierto
  fireEvent.change(document.getElementById("zone-codes")!, { target: { value: "8400\n8401" } });
  fireEvent.click(screen.getAllByText("Cerrar").slice(-1)[0]);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Polígonos (opcional)")).toBeInTheDocument();

  // volviendo a lo cargado ya no hay cambios: cierra sin preguntar
  fireEvent.change(document.getElementById("zone-codes")!, { target: { value: "8400" } });
  fireEvent.mouseDown(backdrop);
  fireEvent.click(backdrop);
  expect(confirm).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByText("Polígonos (opcional)")).not.toBeInTheDocument());
  confirm.mockRestore();
});
