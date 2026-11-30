import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import TurbosProgramadosAviso from "./TurbosProgramadosAviso";
import { authFetch } from "../../lib/authFetch";

jest.mock("../../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;
const responde = (turbos: unknown[]) => mockAuthFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ok: true, turbos }) } as any);

beforeEach(() => mockAuthFetch.mockReset());

test("con Turbos para otro día avisa que no se entreguen antes y lista cada uno con día y franja", async () => {
  responde([{ tracking: "48407506283", store_name: "FIX SALUD", dia: "2026-11-04", desde: "10:00", hasta: "12:00" }]);
  render(<TurbosProgramadosAviso token="tok" />);
  expect(await screen.findByText("Tenés 1 Turbo para otro día")).toBeInTheDocument();
  expect(screen.getByText(/No los entregues antes del día prometido/)).toBeInTheDocument();
  expect(screen.getByText("48407506283 · FIX SALUD: el 04/11 de 10:00 a 12:00")).toBeInTheDocument();
  expect(mockAuthFetch).toHaveBeenCalledWith("/v2/turbo/seller/scheduled", { token: "tok" });
});

test("sin Turbos programados, o si el pedido falla, no muestra nada", async () => {
  responde([]);
  const { container, rerender } = render(<TurbosProgramadosAviso token="tok" />);
  await waitFor(() => expect(mockAuthFetch).toHaveBeenCalled());
  expect(container.textContent).toBe("");
  mockAuthFetch.mockRejectedValue(new Error("sin red"));
  rerender(<TurbosProgramadosAviso token="otro" />);
  await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(2));
  expect(container.textContent).toBe("");
});
