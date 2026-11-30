// LynxPack para Liquidaciones (auditoría 19-nov-2026, PAN-07): quien no opera
// LynxPack entra solo a los Cobros a revisar, sin cotizador ni órdenes.
import React from "react";
import { render, screen } from "@testing-library/react";
import LynxPack from "./LynxPack";
import { authFetch } from "../lib/authFetch";

let mockPermisos: string[] = [];
jest.mock("../context/AuthContext", () => ({ useAuth: () => ({ token: "tok", rol: "ADMIN", permissions: mockPermisos }) }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const ALERTA = {
  paymentId: "9", orderId: "42", mpPaymentId: "1", status: "pendiente", statusDetail: null, amount: 100, currency: "ARS",
  alerta: "doble_cobro", descripcion: "Doble cobro", updatedAt: "2026-11-19T15:00:00Z", orderStatus: "pagada", orderPrice: 100,
};

test("solo Liquidaciones: ve los Cobros a revisar y no pide órdenes ni cotizaciones", async () => {
  mockPermisos = ["liquidaciones.ver"];
  const pedidos: string[] = [];
  mockAuthFetch.mockImplementation(async (path: string) => {
    pedidos.push(path);
    return { ok: true, status: 200, json: async () => ({ ok: true, alertas: [ALERTA] }) } as any;
  });
  render(<LynxPack />);
  expect(await screen.findByText(/Orden #42/)).toBeInTheDocument();
  expect(pedidos.every((p) => p.startsWith("/v2/lynxpack/orders/alertas"))).toBe(true);
  expect(screen.queryByRole("button", { name: "Marcar resuelta" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Ver orden" })).not.toBeInTheDocument();
});
