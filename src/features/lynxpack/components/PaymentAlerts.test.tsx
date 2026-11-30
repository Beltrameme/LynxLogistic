// Cobros a revisar: lista los pagos con alerta abierta, abre la orden y marca
// resuelta la alerta (con confirmación). Mismo patrón de mocks que
// TurboConfigPage.test.tsx.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PaymentAlerts } from "./PaymentAlerts";
import { authFetch } from "../../../lib/authFetch";

jest.mock("../../../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const ALERTA = {
  paymentId: "9",
  orderId: "42",
  mpPaymentId: "1234567",
  status: "pendiente",
  statusDetail: "aprobado_duplicado",
  amount: 7755,
  currency: "ARS",
  alerta: "doble_cobro",
  descripcion: "Doble cobro: hay que devolver uno de los pagos",
  updatedAt: "2026-10-31T15:00:00Z",
  orderStatus: "pagada",
  orderPrice: 7755,
};

type Call = { path: string; method: string };

function serve(alertas: unknown[]) {
  const calls: Call[] = [];
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    calls.push({ path, method });
    const payload =
      method === "POST"
        ? { ok: true, alerta: { ...ALERTA, resueltaAt: "2026-10-31T16:00:00Z" } }
        : { ok: true, alertas };
    return { ok: true, status: 200, json: async () => payload } as unknown as Response;
  });
  return calls;
}

describe("PaymentAlerts — Cobros a revisar", () => {
  // Auditoría de permisos 19-nov-2026, PAN-07.
  test("sin permiso de resolver ni de abrir órdenes, solo se listan", async () => {
    serve([ALERTA]);
    render(<PaymentAlerts />);
    expect(await screen.findByText(/Orden #42 · Doble cobro/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Marcar resuelta" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ver orden" })).not.toBeInTheDocument();
  });

  beforeEach(() => {
    mockAuthFetch.mockReset();
  });

  test("lista las alertas abiertas y «Ver orden» abre la orden", async () => {
    serve([ALERTA]);
    const onOpen = jest.fn();
    render(<PaymentAlerts puedeResolver onOpen={onOpen} />);

    expect(await screen.findByText(/Orden #42 · Doble cobro/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Ver orden" }));
    expect(onOpen).toHaveBeenCalledWith("42");
  });

  test("«Marcar resuelta» pide confirmación, llama al servidor y saca la fila", async () => {
    const calls = serve([ALERTA]);
    const confirmar = jest.spyOn(window, "confirm").mockReturnValue(true);
    render(<PaymentAlerts puedeResolver onOpen={() => {}} />);

    await screen.findByText(/Orden #42/);
    fireEvent.click(screen.getByRole("button", { name: "Marcar resuelta" }));

    await waitFor(() => expect(screen.queryByText(/Orden #42/)).not.toBeInTheDocument());
    expect(confirmar).toHaveBeenCalled();
    expect(calls).toContainEqual({ path: "/v2/lynxpack/orders/42/alertas/9/resolver", method: "POST" });
    expect(screen.getByText("No hay cobros a revisar.")).toBeInTheDocument();
    confirmar.mockRestore();
  });

  test("si no se confirma, no se toca nada", async () => {
    const calls = serve([ALERTA]);
    const confirmar = jest.spyOn(window, "confirm").mockReturnValue(false);
    render(<PaymentAlerts puedeResolver onOpen={() => {}} />);

    await screen.findByText(/Orden #42/);
    fireEvent.click(screen.getByRole("button", { name: "Marcar resuelta" }));

    expect(calls.some((c) => c.method === "POST")).toBe(false);
    expect(screen.getByText(/Orden #42/)).toBeInTheDocument();
    confirmar.mockRestore();
  });
});
