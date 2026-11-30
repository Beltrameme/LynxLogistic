// Envíos → Lista de envíos: estado Lynx (ops_status) y estado del proveedor
// (status_ml) en columnas separadas; el tipo de fecha viaja al backend y la
// pantalla no vuelve a filtrar fechas con otra regla.
import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import Deliveries from "./Deliveries";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
// react-router-dom v7 no resuelve bajo el jest de este repo (mismo patrón que
// ColectasEnVivoPage.test): useSearchParams sobre la URL de jsdom. Así «F5» es
// desmontar y volver a montar con la misma URL.
jest.mock("react-router-dom", () => {
  const R = require("react");
  return {
    useSearchParams: () => {
      const [p, setP] = R.useState(() => new URLSearchParams((globalThis as any).location.search));
      const set = (next: any) => setP((prev: URLSearchParams) => {
        const n = typeof next === "function" ? next(prev) : new URLSearchParams(next);
        const q = n.toString();
        (globalThis as any).history.replaceState({}, "", q ? `?${q}` : (globalThis as any).location.pathname);
        return n;
      });
      return [p, set];
    },
  };
}, { virtual: true });
const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const base = { store_id: 1, account_id: 2, nombre_destinatario: "Ana", direccion: "Calle 1", codigo_postal: "1406", localidad: "CABA", tipo_envio: "flex", status: "En camino" };
const DELIVERIES = [
  // OAuth confirmado como colectado por LightData: Lynx «Colectado», ML «En camino».
  { ...base, id: 101, tracking: "45000000101", ops_status: "COLLECTED", status_ml: "shipped",
    fecha_wynflex: "2026-09-14T13:00:00.000Z", fecha_sistema: "2026-09-14T13:00:00.000Z", collected_at: "2026-09-14T01:30:00.000Z", collected_source: "lightdata" },
  // Sin proveedor: la columna externa muestra «—». El texto comercial dice otra cosa: no se usa para el estado Lynx.
  { ...base, id: 102, tracking: "45000000102", ops_status: "ENTERED", status_ml: null, status: "Entregado",
    fecha_wynflex: "2026-09-01T13:00:00.000Z", fecha_sistema: "2026-09-01T13:00:00.000Z" },
  // No entregado según ML: no se pinta como entregado.
  { ...base, id: 103, tracking: "45000000103", ops_status: "NOT_DELIVERED", status_ml: "not_delivered",
    fecha_wynflex: "2026-09-14T13:00:00.000Z", fecha_sistema: "2026-09-14T13:00:00.000Z", ultima_asignacion_at: "2026-09-15T11:30:00.000Z", asignaciones: 2 },
];
const json = (body: any) => Promise.resolve({ ok: true, status: 200, json: async () => body } as any);

beforeEach(() => {
  window.history.replaceState({}, "", "/admin/envios");
  mockUseAuth.mockReturnValue({ token: "tok", adminProfile: "ADMIN_TOTAL", isAuthenticated: true, permissions: ["envios.ver", "envios.editar", "envios.asignar"] } as unknown as ReturnType<typeof useAuth>);
  mockAuthFetch.mockImplementation(((path: string) => {
    // Tiendas y choferes llegan juntos, solo con nombres (permisos de Envíos).
    if (path === "/v2/deliveries/options") return json({ ok: true, stores: [{ id: 1, nombre_fantasia: "Tienda Uno" }], drivers: [] });
    if (path.startsWith("/v2/deliveries")) return json({ ok: true, deliveries: DELIVERIES });
    return json({ ok: true });
  }) as any);
});
afterEach(() => jest.clearAllMocks());

const rowOf = async (tracking: string) => {
  const cell = await screen.findByText(tracking);
  return cell.closest("tr") as HTMLElement; // eslint-disable-line testing-library/no-node-access
};

test("estado Lynx y estado del proveedor en columnas separadas; sin proveedor, «—»", async () => {
  render(<Deliveries />);
  expect(await screen.findByRole("columnheader", { name: "Estado Lynx" })).toBeInTheDocument();
  expect(screen.getByRole("columnheader", { name: "Estado proveedor" })).toBeInTheDocument();

  const colectado = await rowOf("45000000101");
  expect(within(colectado).getByText("Colectado")).toBeInTheDocument();
  expect(within(colectado).getByText("Mercado Libre: En camino")).toBeInTheDocument();

  const sinProveedor = await rowOf("45000000102");
  expect(within(sinProveedor).getByText("Ingresado")).toBeInTheDocument();
  const celdas = within(sinProveedor).getAllByRole("cell");
  expect(celdas[celdas.length - 1]).toHaveTextContent(/^—$/); // columna del proveedor
  expect(within(sinProveedor).queryByText("Entregado")).toBeNull(); // no se deriva del texto comercial

  const noEntregado = await rowOf("45000000103");
  expect(within(noEntregado).getByText("Mercado Libre: No entregado")).toHaveStyle({ color: expect.anything() });
  expect(within(noEntregado).getByText("No entregado (en custodia)")).toBeInTheDocument();
});

test("«No entregado» no se pinta como entregado (verde)", async () => {
  render(<Deliveries />);
  const noEntregado = await rowOf("45000000103");
  const entregadoVerde = within(await rowOf("45000000101")).getByText("Colectado"); // referencia de otro tono
  const badge = within(noEntregado).getByText("Mercado Libre: No entregado");
  expect(badge.getAttribute("style")).not.toEqual(entregadoVerde.getAttribute("style"));
});

test("el tipo de fecha viaja al backend (date_type) con el rango; la pantalla no refiltra fechas", async () => {
  render(<Deliveries />);
  await rowOf("45000000101");
  const first = String(mockAuthFetch.mock.calls.find((c) => String(c[0]).startsWith("/v2/deliveries"))?.[0]);
  expect(first).toMatch(/date_type=sistema/);

  // Las fechas están siempre a la vista en el panel (sin abrir nada).
  fireEvent.change(await screen.findByLabelText("Tipo de fecha"), { target: { value: "colecta" } });
  fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2026-09-13" } });
  fireEvent.change(screen.getByLabelText("Hasta"), { target: { value: "2026-09-13" } });
  // Sin botón «Filtrar»: las fechas se aplican solas (con debounce).

  await waitFor(() => {
    // Solo la consulta de la lista: /options y /label-qr también cuelgan de /v2/deliveries.
    const urls = mockAuthFetch.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith("/v2/deliveries?"));
    expect(urls[urls.length - 1]).toBe("/v2/deliveries?date_type=colecta&date_from=2026-09-13&date_to=2026-09-13");
  });
  // El backend devolvió también filas con fecha de sistema fuera del rango: se muestran igual (no hay refiltro).
  expect(await screen.findByText("45000000102")).toBeInTheDocument();
});


test("las fechas se muestran en el día argentino (el mismo que usan los filtros), no en el día UTC", async () => {
  render(<Deliveries />);
  // collected_at 22:30 del 13 en AR llega como instante UTC del 14 a la 01:30.
  fireEvent.click(await screen.findByText("45000000101"));
  expect(await screen.findByText("13/09/2026 22:30")).toBeInTheDocument();
  expect(screen.queryByText("14/09/2026 01:30")).toBeNull();
});

/* ---------- Panel de filtros (rediseño) ---------- */

describe("panel de filtros", () => {
  // 201 sin chofer · 202 en recorrido abierto de Ana (manda el recorrido) ·
  // 203 cancelado sin chofer · 204 asignado a mano a Ana.
  const ROWS = [
    { ...base, id: 201, tracking: "45000000201", store_id: 1, ops_status: "DELIVERED", status_ml: "ready_to_ship",
      effective_driver_source: null, effective_driver_id: null },
    { ...base, id: 202, tracking: "45000000202", store_id: 2, ops_status: "OUT_FOR_DELIVERY", status_ml: "ready_to_ship",
      effective_driver_source: "ROUTE", effective_driver_id: 7 },
    { ...base, id: 203, tracking: "45000000203", store_id: 1, ops_status: "CANCELLED", status_ml: "cancelled",
      effective_driver_source: null, effective_driver_id: null },
    { ...base, id: 204, tracking: "45000000204", store_id: 2, ops_status: "OUT_FOR_DELIVERY", status_ml: "shipped",
      effective_driver_source: "LEGACY", effective_driver_id: 7, driver_id: 7 },
  ];
  const TRACKINGS = ROWS.map((r) => r.tracking);

  beforeEach(() => {
    mockAuthFetch.mockImplementation(((path: string, init?: RequestInit) => {
      if (init?.method === "PUT") return json({ ok: true });
      if (path.startsWith("/v2/deliveries/label-qr")) return json({ ok: true, qrs: [] });
      if (path === "/v2/deliveries/options") {
        return json({ ok: true,
          stores: [{ id: 1, nombre_fantasia: "Tienda Uno" }, { id: 2, nombre_fantasia: "Tienda Dos" }],
          drivers: [
            { id: 7, user_id: 70, first_name: "Ana", last_name: "Ruiz" },
            { id: 8, user_id: 80, first_name: "Beto", last_name: "Sosa" },
          ] });
      }
      if (path.startsWith("/v2/deliveries")) return json({ ok: true, deliveries: ROWS });
      return json({ ok: true });
    }) as any);
  });

  const visibleTrackings = () => TRACKINGS.filter((t) => screen.queryByText(t));
  const pick = (comboName: string, optionName: string) => {
    fireEvent.mouseDown(screen.getByRole("combobox", { name: comboName }));
    fireEvent.click(screen.getByRole("option", { name: new RegExp(optionName) }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: `Buscar en ${comboName}` }), { key: "Escape" });
  };
  const todayLabel = () => {
    const [y, m, d] = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date()).split("-");
    return `${d}/${m}/${y}`;
  };
  // eslint-disable-next-line testing-library/no-node-access
  const kpi = (label: string) => screen.getByText(label).nextSibling?.textContent;

  test("KPIs por Estado Lynx: cancelados aparte, nunca como pendientes", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    expect(kpi("Entregados")).toBe("1");
    expect(kpi("Pendientes")).toBe("2");
    expect(kpi("Cancelados")).toBe("1");
    // eslint-disable-next-line testing-library/no-node-access
    expect(screen.getByText("Pendientes").parentElement).toHaveAttribute("title", expect.stringContaining("No incluye cancelados"));
  });

  test("Estado Lynx (OR) y Estado proveedor (AND) independientes", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    pick("Estado Lynx", "^Entregado");
    pick("Estado Lynx", "En camino");
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000201", "45000000202", "45000000204"]));

    pick("Estado proveedor", "Listo para enviar");
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000201", "45000000202"]));
    // El resumen sigue el orden del ciclo operativo.
    expect(screen.getByText("Estado Lynx: En camino, Entregado")).toBeInTheDocument();

    // Quitar un chip aplica al instante y deja el otro filtro.
    fireEvent.click(screen.getByRole("button", { name: /Quitar filtro Estado Lynx/ }));
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000201", "45000000202"]));
  });

  test("tiendas por store_id", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    pick("Tiendas", "Tienda Dos");
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000202", "45000000204"]));
  });

  test("Asignado: el chofer solo se habilita con «Sí» y se limpia al salir", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    const chofer = () => screen.getByRole("combobox", { name: "Chofer" });
    expect(chofer()).toHaveAttribute("aria-disabled", "true");

    fireEvent.click(screen.getByRole("radio", { name: "Sí" }));
    expect(chofer()).not.toHaveAttribute("aria-disabled");
    pick("Chofer", "Ana Ruiz");
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000202", "45000000204"]));

    fireEvent.click(screen.getByRole("radio", { name: "No" }));
    expect(within(chofer()).queryByText("Ana Ruiz")).toBeNull();
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000201", "45000000203"]));
  });

  test("asignación masiva y después filtrar por chofer: manda la relación efectiva", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");

    // Se asigna a Beto un envío sin chofer (201) y uno en recorrido de Ana (202).
    fireEvent.click(screen.getByRole("checkbox", { name: "Seleccionar envío 201" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Seleccionar envío 202" }));
    fireEvent.focus(screen.getByPlaceholderText("Buscar driver..."));
    fireEvent.mouseDown(screen.getByRole("button", { name: "Beto Sosa" }));
    fireEvent.click(screen.getByRole("button", { name: "Asignar a 2 envíos" }));
    await waitFor(() => expect(mockAuthFetch.mock.calls.filter((c) => (c[1] as RequestInit)?.method === "PUT")).toHaveLength(2));

    fireEvent.click(screen.getByRole("radio", { name: "Sí" }));
    pick("Chofer", "Beto Sosa");
    // 201 pasa a Beto; 202 sigue en el recorrido de Ana (igual que al recargar).
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000201"]));
  });

  test("Limpiar vuelve a Hoy y sin «Desde» se pide confirmación antes de traer todo", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    const deliveryCalls = () => mockAuthFetch.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith("/v2/deliveries?"));
    const before = deliveryCalls().length;

    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Hasta"), { target: { value: "" } });
    expect(await screen.findByText(/todo el historial de envíos/)).toBeInTheDocument();
    expect(screen.getByText("Fecha sistema: " + todayLabel())).toBeInTheDocument(); // sigue aplicado Hoy
    expect(deliveryCalls()).toHaveLength(before); // todavía no consultó

    fireEvent.click(screen.getByRole("button", { name: "Consultar igual" }));
    await waitFor(() => expect(deliveryCalls()[deliveryCalls().length - 1]).toBe("/v2/deliveries?date_type=sistema"));

    fireEvent.click(screen.getByRole("button", { name: "Limpiar filtros" }));
    await waitFor(() => expect(deliveryCalls()[deliveryCalls().length - 1]).toMatch(/date_from=\d{4}-\d{2}-\d{2}&date_to=\d{4}-\d{2}-\d{2}$/));
  });

  test("Desde posterior a Hasta: no consulta", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2026-11-20" } });
    fireEvent.change(screen.getByLabelText("Hasta"), { target: { value: "2026-11-10" } });
    const before = mockAuthFetch.mock.calls.length;
    expect(await screen.findByRole("alert")).toHaveTextContent("posterior");
    expect(mockAuthFetch.mock.calls.slice(before).some((c) => String(c[0]).includes("2026-11-20"))).toBe(false);
  });

  /* ---------- Segunda iteración: aplicación automática, URL, refresco ---------- */

  test("textos con debounce: no filtra en cada tecla y el campo conserva el foco", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    const search = screen.getByLabelText("Búsqueda global");
    search.focus();
    fireEvent.change(search, { target: { value: "4500000020" } });
    fireEvent.change(search, { target: { value: "45000000204" } });
    // Recién escrito: todavía no se aplicó.
    expect(visibleTrackings()).toEqual(TRACKINGS);
    expect(screen.getByText("Actualizando…")).toBeInTheDocument();
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000204"]));
    expect(search).toHaveFocus();
    // Filtrar por texto no vuelve a pedir al backend.
    expect(mockAuthFetch.mock.calls.filter((c) => String(c[0]).startsWith("/v2/deliveries?"))).toHaveLength(1);
  });

  test("el multiselect no se cierra al elegir y aplica cada elección al instante", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    fireEvent.mouseDown(screen.getByRole("combobox", { name: "Tiendas" }));
    fireEvent.click(screen.getByRole("option", { name: /Tienda Dos/ }));
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000202", "45000000204"]));
    expect(screen.getByRole("listbox")).toBeInTheDocument(); // sigue abierto
    fireEvent.click(screen.getByRole("option", { name: /Tienda Uno/ }));
    await waitFor(() => expect(visibleTrackings()).toEqual(TRACKINGS));
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  test("quitar un chip saca solo ese filtro", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    pick("Tiendas", "Tienda Dos");
    pick("Estado proveedor", "Listo para enviar");
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000202"]));

    fireEvent.click(screen.getByRole("button", { name: /Quitar filtro Tiendas/ }));
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000201", "45000000202"]));
    expect(screen.getByText("Proveedor: Listo para enviar")).toBeInTheDocument();
    expect(screen.queryByText(/^Tiendas:/)).toBeNull();
  });

  test("los filtros quedan en la URL y F5 vuelve a la misma consulta", async () => {
    const view = render(<Deliveries />);
    await screen.findByText("45000000201");
    fireEvent.change(screen.getByLabelText("Tipo de fecha"), { target: { value: "colecta" } });
    pick("Tiendas", "Tienda Dos");
    pick("Estado Lynx", "En camino");
    fireEvent.click(screen.getByRole("radio", { name: "Sí" }));
    pick("Chofer", "Ana Ruiz");
    fireEvent.click(screen.getByRole("button", { name: /Filtros avanzados/ }));
    fireEvent.change(screen.getByLabelText("Localidad"), { target: { value: "CABA" } });
    await waitFor(() => expect(window.location.search).toContain("loc=CABA"));

    const params = new URLSearchParams(window.location.search);
    expect(params.get("tf")).toBe("colecta");
    expect(params.getAll("tienda")).toEqual(["2"]);
    expect(params.getAll("lynx")).toEqual(["OUT_FOR_DELIVERY"]);
    expect(params.get("asig")).toBe("si");
    expect(params.getAll("chofer")).toEqual(["7"]);
    // Nada de sesión en la URL.
    expect(window.location.search).not.toMatch(/tok/);

    // «F5»: se desmonta y se vuelve a montar con la misma URL.
    view.unmount();
    mockAuthFetch.mockClear();
    render(<Deliveries />);
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000202", "45000000204"]));
    expect(String(mockAuthFetch.mock.calls.find((c) => String(c[0]).startsWith("/v2/deliveries?"))?.[0])).toMatch(/date_type=colecta/);
    expect(screen.getByLabelText("Tipo de fecha")).toHaveValue("colecta");
    expect(within(screen.getByRole("combobox", { name: "Tiendas" })).getByText("Tienda Dos")).toBeInTheDocument();
    expect(within(screen.getByRole("combobox", { name: "Chofer" })).getByText("Ana Ruiz")).toBeInTheDocument();
    expect(screen.getByText("Asignado: Sí · Ana Ruiz")).toBeInTheDocument();
    expect(screen.getByText("Localidad: CABA")).toBeInTheDocument();
  });

  test("un link con filtros abre la misma consulta; sin parámetros, los de siempre", async () => {
    window.history.replaceState({}, "", "/admin/envios?desde=2026-11-01&hasta=2026-11-05&prov=ready_to_ship&asig=no");
    render(<Deliveries />);
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000201"]));
    expect(String(mockAuthFetch.mock.calls.find((c) => String(c[0]).startsWith("/v2/deliveries?"))?.[0]))
      .toBe("/v2/deliveries?date_type=sistema&date_from=2026-11-01&date_to=2026-11-05");
    expect(screen.getByLabelText("Desde")).toHaveValue("2026-11-01");
  });

  test("Actualizar vuelve a consultar con los mismos filtros, sin tapar la tabla ni limpiar la selección", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    fireEvent.change(screen.getByLabelText("Tipo de fecha"), { target: { value: "asignacion" } });
    pick("Tiendas", "Tienda Dos");
    await waitFor(() => expect(visibleTrackings()).toEqual(["45000000202", "45000000204"]));
    fireEvent.click(screen.getByRole("checkbox", { name: "Seleccionar envío 202" }));

    const deliveryCalls = () => mockAuthFetch.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith("/v2/deliveries?"));
    const before = deliveryCalls();
    const refresh = screen.getByRole("button", { name: "Actualizar envíos" });
    expect(refresh).toHaveAttribute("title", "Actualizar envíos");
    fireEvent.click(refresh);
    fireEvent.click(refresh); // doble clic: una sola consulta
    expect(refresh).toBeDisabled();
    expect(screen.queryByText("Cargando envíos...")).toBeNull(); // la tabla sigue a la vista

    await waitFor(() => expect(refresh).not.toBeDisabled());
    expect(deliveryCalls()).toHaveLength(before.length + 1);
    expect(deliveryCalls()[deliveryCalls().length - 1]).toBe(before[before.length - 1]);
    expect(visibleTrackings()).toEqual(["45000000202", "45000000204"]);
    expect(screen.getByRole("checkbox", { name: "Seleccionar envío 202" })).toBeChecked();
  });

  test("Dirección, Localidad y CP: texto libre, sin autocompletado del navegador", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    fireEvent.click(screen.getByRole("button", { name: /Filtros avanzados/ }));
    for (const label of ["Dirección", "Localidad", "Código postal"]) {
      const input = screen.getByLabelText(label);
      expect(input).toHaveAttribute("type", "text");
      expect(input).toHaveAttribute("autocomplete", "off");
      expect(input.getAttribute("name")).not.toMatch(/address|postal|zip|city|direccion|localidad/i);
      expect(input).not.toHaveAttribute("list");
    }
    expect(screen.getByLabelText("Código postal")).toHaveAttribute("inputmode", "text");
  });

  test("ya no hay botón «Filtrar»", async () => {
    render(<Deliveries />);
    await screen.findByText("45000000201");
    expect(screen.queryByRole("button", { name: "Filtrar" })).toBeNull();
  });
});
