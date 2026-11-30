// «Tiene envíos Turbo» en Editar tienda: se guarda al tildar, con
// PUT /v2/stores/:id/turbo-enabled, aparte de «Guardar datos». Solo decide si
// la tienda se dibuja en Turbo · En vivo.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditStoreModal } from "./Stores";
import { authFetch } from "../lib/authFetch";

// La ficha pregunta por el permiso de credenciales (token de la API externa).
jest.mock("../context/AuthContext", () => ({ useAuth: () => ({ permissions: ["tiendas.gestionar"] }) }));
jest.mock("../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const TIENDA = {
  id: 3, slug: "3", name: "Tienda Sur", business_name: "—", tarifaID: null, externalToken: "", address: "", postalCode: "",
  active: true, turboEnabled: false, createdAt: null, updatedAt: null, latitude: null, longitude: null,
  geoConfirmedAt: null, geoConfirmedBy: null, geoConfirmedRole: null, geoProposedLatitude: null, geoProposedLongitude: null,
  geoProposedAt: null, geoProposedBy: null,
};

// readJsonSafe lee el cuerpo solo si la respuesta dice que es JSON.
const JSON_CT = { get: () => "application/json" };

type Pedido = { path: string; method: string; body: any };
let pedidos: Pedido[];
function serve(turboOk = true) {
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    pedidos.push({ path, method, body: init.body ? JSON.parse(init.body) : null });
    if (path === "/v2/stores/3/turbo-enabled" && !turboOk) {
      return { ok: false, status: 403, headers: JSON_CT, json: async () => ({ ok: false, error: "Acceso denegado" }) } as any;
    }
    return { ok: true, status: 200, headers: JSON_CT, json: async () => ({ ok: true }) } as any;
  });
}
const turboPuts = () => pedidos.filter((p) => p.path === "/v2/stores/3/turbo-enabled");

function montar(store = TIENDA) {
  const onChanged = jest.fn();
  render(<EditStoreModal token="tok" store={store as any} allSellers={[]} storeTariffs={[]} onClose={jest.fn()} onChanged={onChanged} />);
  return { onChanged };
}

describe("Tiendas — Tiene envíos Turbo", () => {
  beforeEach(() => {
    pedidos = [];
    mockAuthFetch.mockReset();
  });

  test("tildarla la guarda sola y destildarla también", async () => {
    serve();
    const { onChanged } = montar();
    const casilla = screen.getByLabelText(/Tiene envíos Turbo/) as HTMLInputElement;
    expect(casilla.checked).toBe(false);

    fireEvent.click(casilla);
    await waitFor(() => expect((screen.getByLabelText(/Tiene envíos Turbo/) as HTMLInputElement).checked).toBe(true));
    expect(turboPuts()).toEqual([{ path: "/v2/stores/3/turbo-enabled", method: "PUT", body: { turbo_enabled: true } }]);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(pedidos.some((p) => p.path === "/v2/stores/3" && p.method === "PUT")).toBe(false);

    fireEvent.click(screen.getByLabelText(/Tiene envíos Turbo/));
    await waitFor(() => expect((screen.getByLabelText(/Tiene envíos Turbo/) as HTMLInputElement).checked).toBe(false));
    expect(turboPuts()[1].body).toEqual({ turbo_enabled: false });
  });

  test("arranca tildada si la tienda ya está marcada", () => {
    serve();
    montar({ ...TIENDA, turboEnabled: true });
    expect((screen.getByLabelText(/Tiene envíos Turbo/) as HTMLInputElement).checked).toBe(true);
  });

  test("si el servidor no la guarda, queda como estaba y lo dice", async () => {
    serve(false);
    const { onChanged } = montar();
    fireEvent.click(screen.getByLabelText(/Tiene envíos Turbo/));
    await waitFor(() => expect(turboPuts()).toHaveLength(1));
    await waitFor(() => expect((screen.getByLabelText(/Tiene envíos Turbo/) as HTMLInputElement).checked).toBe(false));
    expect(onChanged).not.toHaveBeenCalled();
    expect(await screen.findByText("Acceso denegado")).toBeInTheDocument();
  });
});
