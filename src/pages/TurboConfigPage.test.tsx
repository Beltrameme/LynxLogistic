// Configuración del Turbo: el interruptor «Despacho automático» guarda en el
// momento y «Guardar parámetros» ya no manda `active`. Mismo patrón de mocks
// que BaulPage.test.tsx.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import TurboConfigPage from "./TurboConfigPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({
  useAuth: jest.fn(),
}));
jest.mock("../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

function authValue(overrides: Partial<ReturnType<typeof useAuth>>): ReturnType<typeof useAuth> {
  return {
    token: "tok", user: null, rol: null, username: null, userId: null, firstName: null, lastName: null,
    fullName: null, displayName: null, isAuthenticated: true, capabilities: null, capabilitiesLoading: false, permissions: null,
    adminProfile: null, mustChangePassword: false, login: () => {}, logout: () => {},
    ...overrides,
  };
}

const CONFIG = {
  active: true, radius_km: 5, promise_hours: 3, position_max_age_minutes: 10, store_driver_radius_km: 4,
  store_offer_timeout_seconds: null, rings: [{ radius_km: 3, ring_size: 3, offer_timeout_seconds: 60 }], updated_at: "2026-10-30T12:00:00Z",
};

type Call = { path: string; method: string; body: any };
function serve() {
  const calls: Call[] = [];
  let saved = { ...CONFIG };
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, method, body });
    let payload: any = { ok: true };
    if (path === "/v2/turbo/config" || path === "/v2/turbo/config/vista") {
      if (method === "PUT") saved = { ...saved, ...body, updated_at: "2026-10-31T15:00:00Z" };
      payload = { ok: true, config: saved };
    } else if (path === "/v2/turbo/windows") payload = { ok: true, windows: [] };
    else if (path === "/v2/turbo/stores") payload = { ok: true, stores: [] };
    else if (path === "/v2/routes/drivers") payload = { ok: true, drivers: [] };
    else if (path === "/v2/turbo/store-drivers") payload = { ok: true, stores: [] };
    return { ok: true, status: 200, json: async () => payload } as any;
  });
  return calls;
}

const puts = (calls: Call[]) => calls.filter((c) => c.method === "PUT" && c.path === "/v2/turbo/config");

describe("TurboConfigPage — Despacho automático", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockUseAuth.mockReturnValue(authValue({ capabilities: { db_access: true } }));
  });

  test("el interruptor guarda al tocarlo, con confirmación, sin borrar los parámetros que se están editando", async () => {
    const calls = serve();
    const confirm = jest.spyOn(window, "confirm").mockReturnValue(true);
    render(<TurboConfigPage />);
    expect(await screen.findByText(/Despacho automático encendido/)).toBeInTheDocument();
    // un parámetro a medio editar
    fireEvent.change(document.getElementById("turbo-radius_km") as HTMLInputElement, { target: { value: "7" } });

    fireEvent.click(document.getElementById("turbo-active") as HTMLInputElement);
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/Apagar el despacho automático/));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0].body).toEqual({ active: false });
    // el rótulo lee lo guardado
    await waitFor(() => expect(document.getElementById("turbo-active")!.closest("label")).toHaveTextContent("Despacho automático apagado"));
    expect(document.getElementById("turbo-active")).not.toBeChecked();
    expect((document.getElementById("turbo-radius_km") as HTMLInputElement).value).toBe("7");
    confirm.mockRestore();
  });

  test("si no se confirma, no se manda nada y queda como estaba", async () => {
    const calls = serve();
    const confirm = jest.spyOn(window, "confirm").mockReturnValue(false);
    render(<TurboConfigPage />);
    await screen.findByText(/Despacho automático encendido/);
    fireEvent.click(document.getElementById("turbo-active") as HTMLInputElement);
    expect(confirm).toHaveBeenCalled();
    expect(puts(calls)).toHaveLength(0);
    expect(document.getElementById("turbo-active")).toBeChecked();
    confirm.mockRestore();
  });

  test("«Guardar parámetros» no manda active", async () => {
    const calls = serve();
    render(<TurboConfigPage />);
    await screen.findByText(/Despacho automático encendido/);
    fireEvent.change(document.getElementById("turbo-radius_km") as HTMLInputElement, { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar parámetros" }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0].body).not.toHaveProperty("active");
    expect(puts(calls)[0].body.radius_km).toBe(7);
  });

  // Grupos de Turbos: topes por turno, minutos por parada, margen.
  test("los topes y los minutos se guardan como números y el fin del turno mañana como hora", async () => {
    const calls = serve();
    render(<TurboConfigPage />);
    await screen.findByText(/Despacho automático encendido/);
    expect((document.getElementById("turbo-max_turbos_morning") as HTMLInputElement).value).toBe("10");
    expect((document.getElementById("turbo-max_turbos_other") as HTMLInputElement).value).toBe("5");
    expect((document.getElementById("turbo-morning_until") as HTMLInputElement).value).toBe("13:00");
    fireEvent.change(document.getElementById("turbo-max_turbos_morning") as HTMLInputElement, { target: { value: "8" } });
    fireEvent.change(document.getElementById("turbo-morning_until") as HTMLInputElement, { target: { value: "12:30" } });
    fireEvent.change(document.getElementById("turbo-plan_margin_minutes") as HTMLInputElement, { target: { value: "15" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar parámetros" }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    const body = puts(calls)[0].body;
    expect(body.max_turbos_morning).toBe(8);
    expect(body.max_turbos_other).toBe(5);
    expect(body.morning_until).toBe("12:30");
    expect(body.plan_margin_minutes).toBe(15);
    expect(body.pickup_minutes).toBe(10);
    // Lotes: prendidos por defecto, el sí/no viaja como booleano.
    expect(body.lote_enabled).toBe(true);
    expect(body.lote_split_minutes).toBe(10);
  });

  test("grupos con varias tiendas: apagado por defecto (store); prendido manda free", async () => {
    const calls = serve();
    render(<TurboConfigPage />);
    await screen.findByText(/Despacho automático encendido/);
    expect(document.getElementById("turbo-group_mode")).not.toBeChecked();
    fireEvent.click(document.getElementById("turbo-group_mode") as HTMLInputElement);
    fireEvent.click(screen.getByRole("button", { name: "Guardar parámetros" }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0].body.group_mode).toBe("free");
  });

  test("apagar los lotes manda lote_enabled en false", async () => {
    const calls = serve();
    render(<TurboConfigPage />);
    await screen.findByText(/Despacho automático encendido/);
    fireEvent.click(document.getElementById("turbo-lote_enabled") as HTMLInputElement);
    fireEvent.click(screen.getByRole("button", { name: "Guardar parámetros" }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0].body.lote_enabled).toBe(false);
  });
});

// La vista de Turbo · En vivo (popup y lista) es la misma para todos y la
// cambia quien configura Turbo (turbo.configurar); el resto la ve sin poder tocarla.
describe("TurboConfigPage — Vista de Turbo · En vivo", () => {
  beforeEach(() => mockAuthFetch.mockReset());
  const vistas = (calls: Call[]) => calls.filter((c) => c.method === "PUT" && c.path === "/v2/turbo/config/vista");

  test("quien configura Turbo la cambia y se guarda aparte, sin tocar los parámetros", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { db_access: true }, permissions: ["turbo.ver", "turbo.configurar"] }));
    const calls = serve();
    render(<TurboConfigPage />);
    await screen.findByText(/Despacho automático encendido/);
    const popup = document.getElementById("vivo-popup") as HTMLSelectElement;
    const lista = document.getElementById("vivo-lista") as HTMLSelectElement;
    expect(popup.value).toBe("acordeon");
    expect(lista.value).toBe("linea");
    const guardar = screen.getByRole("button", { name: "Guardar vista" });
    expect(guardar).toBeDisabled();
    fireEvent.change(popup, { target: { value: "dos_pasos" } });
    fireEvent.change(lista, { target: { value: "tabla" } });
    fireEvent.click(guardar);
    await waitFor(() => expect(vistas(calls)).toHaveLength(1));
    expect(vistas(calls)[0].body).toEqual({ vivo_popup: "dos_pasos", vivo_lista: "tabla" });
    expect(puts(calls)).toHaveLength(0);
    expect(await screen.findByText("Vista de Turbo · En vivo guardada")).toBeInTheDocument();
  });

  test("quien solo ve u opera Turbo la ve, pero no la puede cambiar", async () => {
    mockUseAuth.mockReturnValue(authValue({ capabilities: { db_access: true }, permissions: ["turbo.ver", "turbo.despachar"] }));
    serve();
    render(<TurboConfigPage />);
    await screen.findByText(/Despacho automático encendido/);
    expect(document.getElementById("vivo-popup")).toBeDisabled();
    expect(document.getElementById("vivo-lista")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Guardar vista" })).toBeNull();
    expect(screen.getByText(/Solo la puede cambiar quien configura Turbo/)).toBeInTheDocument();
  });
});
