// La orden con el despacho fallido (auditoría 31-oct, P6f y P6b): el
// reintento y «Cancelar y reembolsar» son de un ADMIN que opera LynxPack;
// tras un fallo ambiguo, reintentar pide confirmar que el alta no entró.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { OrderPanel } from "./OrderPanel";
import { authFetch } from "../../../lib/authFetch";
import { OrderDetail } from "../types";

jest.mock("../../../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const persona = { name: "Ana", phone: "1", email: "a@x" };

function orden(status: OrderDetail["status"]): OrderDetail {
  return {
    id: "42",
    status,
    statusReason: "Paq.ar no respondió",
    nextStates: [],
    isFinal: false,
    quoteId: "7",
    carrier: "correo",
    productType: "CP",
    deliveredType: "D",
    price: { amount: 5000, currency: "ARS" },
    declaredValue: 15000,
    postalCodeOrigin: "1824",
    postalCodeDestination: "2000",
    sender: persona,
    recipient: persona,
    createdAt: "2026-10-31T15:00:00Z",
    updatedAt: "2026-10-31T15:00:00Z",
    parcels: [],
    events: [],
    payments: [],
  };
}

type Call = { path: string; method: string; body: any };

// `respuestas` por "MÉTODO ruta": una lista que se va consumiendo.
function serve(respuestas: Record<string, { status: number; body: any }[]>) {
  const calls: Call[] = [];
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    calls.push({ path, method, body: init.body ? JSON.parse(init.body) : undefined });
    const cola = respuestas[`${method} ${path}`] ?? [];
    const r = cola.length > 1 ? cola.shift()! : cola[0] ?? { status: 200, body: { ok: true } };
    return { ok: r.status < 400, status: r.status, json: async () => r.body } as unknown as Response;
  });
  return calls;
}

const GET_ORDEN = "GET /v2/lynxpack/orders/42";

describe("OrderPanel — despacho fallido", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
  });

  test("el vendedor no reintenta ni cancela; un admin que opera LynxPack, sí", async () => {
    serve({ [GET_ORDEN]: [{ status: 200, body: { ok: true, order: orden("envio_fallido") } }] });

    const { unmount } = render(<OrderPanel orderId="42" onClose={() => {}} />);
    expect(await screen.findByText(/el reintento del despacho lo hace Lynx/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reintentar despacho" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancelar y reembolsar" })).not.toBeInTheDocument();
    unmount();

    render(<OrderPanel orderId="42" onClose={() => {}} puedeOperar puedeReembolsar />);
    expect(await screen.findByRole("button", { name: "Reintentar despacho" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancelar y reembolsar" })).toBeInTheDocument();
  });

  test("quien opera sin el permiso de reembolsar reintenta pero no ve «Cancelar y reembolsar»", async () => {
    serve({ [GET_ORDEN]: [{ status: 200, body: { ok: true, order: orden("envio_fallido") } }] });
    render(<OrderPanel orderId="42" onClose={() => {}} puedeOperar />);
    expect(await screen.findByRole("button", { name: "Reintentar despacho" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancelar y reembolsar" })).not.toBeInTheDocument();
  });

  test("tras un fallo ambiguo, reintentar pide confirmación y la manda", async () => {
    const calls = serve({
      [GET_ORDEN]: [{ status: 200, body: { ok: true, order: orden("envio_fallido") } }],
      "POST /v2/lynxpack/orders/42/despachar": [
        { status: 409, body: { ok: false, codigo: "confirmar_alta", error: "El intento anterior pudo haber entrado" } },
        { status: 200, body: { ok: true, order: { ...orden("enviada"), trackingNumber: "TN-1" } } },
      ],
    });
    const confirmar = jest.spyOn(window, "confirm").mockReturnValue(true);

    render(<OrderPanel orderId="42" onClose={() => {}} puedeOperar puedeReembolsar />);
    fireEvent.click(await screen.findByRole("button", { name: "Reintentar despacho" }));

    expect(await screen.findByText(/Despachada\. Tracking: TN-1/)).toBeInTheDocument();
    expect(confirmar).toHaveBeenCalled();
    const despachos = calls.filter((c) => c.path.endsWith("/despachar"));
    expect(despachos.map((c) => c.body)).toEqual([{ confirmoQueNoEntro: false }, { confirmoQueNoEntro: true }]);
    confirmar.mockRestore();
  });

  test("«Cancelar y reembolsar» pide el motivo y muestra la orden cancelada", async () => {
    const calls = serve({
      [GET_ORDEN]: [{ status: 200, body: { ok: true, order: orden("envio_fallido") } }],
      "POST /v2/lynxpack/orders/42/cancelar-y-reembolsar": [
        { status: 200, body: { ok: true, order: orden("cancelada") } },
      ],
    });
    const preguntar = jest.spyOn(window, "prompt").mockReturnValue("el transportista no la toma");

    render(<OrderPanel orderId="42" onClose={() => {}} puedeOperar puedeReembolsar />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancelar y reembolsar" }));

    expect(await screen.findByText("Orden cancelada y pago reembolsado.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Cancelar y reembolsar" })).not.toBeInTheDocument());
    expect(calls.find((c) => c.path.endsWith("/cancelar-y-reembolsar"))?.body).toEqual({ motivo: "el transportista no la toma" });
    preguntar.mockRestore();
  });
});

// 4-nov: una orden enviada (alta + etiqueta, sin entregar el paquete) se ve
// en el transportista y se puede cancelar; la de Andreani pide confirmar.
describe("OrderPanel — enviada", () => {
  const enviada = (carrier: "correo" | "andreani") => ({
    ...orden("enviada"),
    carrier,
    productType: carrier === "andreani" ? "ANDR" : "CP",
    trackingNumber: "TN123",
  });

  test("«Ver estado del envío» muestra los eventos del transportista", async () => {
    serve({
      [GET_ORDEN]: [{ status: 200, body: { ok: true, order: enviada("correo") } }],
      "GET /v2/lynxpack/orders/42/seguimiento": [
        {
          status: 200,
          body: {
            ok: true,
            events: [{ date: "2026-11-04T10:00:00-03:00", status: "preImposicion", place: "CTP-BUE GRANDES CLIENTES", detail: null }],
          },
        },
      ],
    });

    render(<OrderPanel orderId="42" onClose={() => {}} puedeOperar puedeReembolsar />);
    fireEvent.click(await screen.findByRole("button", { name: "Ver estado del envío" }));

    expect(await screen.findByText("preImposicion")).toBeInTheDocument();
    expect(screen.getByText(/CTP-BUE GRANDES CLIENTES/)).toBeInTheDocument();
  });

  test("cancelar una enviada de Andreani pide confirmar y lo manda al servidor", async () => {
    const calls = serve({
      [GET_ORDEN]: [{ status: 200, body: { ok: true, order: enviada("andreani") } }],
      "POST /v2/lynxpack/orders/42/cancelar-y-reembolsar": [
        { status: 200, body: { ok: true, order: orden("cancelada") } },
      ],
    });
    const preguntar = jest.spyOn(window, "prompt").mockReturnValue("prueba de punta a punta");
    const confirmar = jest.spyOn(window, "confirm").mockReturnValue(true);

    render(<OrderPanel orderId="42" onClose={() => {}} puedeOperar puedeReembolsar />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancelar y reembolsar" }));

    expect(await screen.findByText("Orden cancelada y pago reembolsado.")).toBeInTheDocument();
    expect(confirmar).toHaveBeenCalled();
    expect(calls.find((c) => c.path.endsWith("/cancelar-y-reembolsar"))?.body).toEqual({
      motivo: "prueba de punta a punta",
      anuladoEnAndreani: true,
    });
    preguntar.mockRestore();
    confirmar.mockRestore();
  });

  test("si no se confirma lo de Andreani, no se cancela nada", async () => {
    const calls = serve({ [GET_ORDEN]: [{ status: 200, body: { ok: true, order: enviada("andreani") } }] });
    const preguntar = jest.spyOn(window, "prompt").mockReturnValue("prueba");
    const confirmar = jest.spyOn(window, "confirm").mockReturnValue(false);

    render(<OrderPanel orderId="42" onClose={() => {}} puedeOperar puedeReembolsar />);
    fireEvent.click(await screen.findByRole("button", { name: "Cancelar y reembolsar" }));

    await waitFor(() => expect(confirmar).toHaveBeenCalled());
    expect(calls.some((c) => c.path.endsWith("/cancelar-y-reembolsar"))).toBe(false);
    preguntar.mockRestore();
    confirmar.mockRestore();
  });
});
