// Conciliación Legacy -> Current: resumen, faltantes con su categoría, y el
// pedido con el rango elegido. Mismo patrón de mocks que LightdataMonitorPage.test.tsx.
import React from "react";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import LightdataReconciliation, { consulta } from "./LightdataReconciliation";
import { authFetch } from "../lib/authFetch";

jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const respuesta = {
  ok: true,
  range: { from: "2026-10-15T16:10:55Z", to: "2026-10-18T00:30:00Z", activation_since: "2026-10-15T16:10:55Z" },
  total: 5573, missing: 2,
  categories: [
    { code: "IN_CURRENT", missing: false, label: "Está en Current", fix: "Nada", count: 5571 },
    { code: "OAUTH_PENDING", missing: true, label: "ML de tienda con OAuth que OAuth no trajo", fix: "Importar desde LightData", count: 1 },
    { code: "CLOSED_AT_SIGHT", missing: true, label: "Ya estaba cerrado en LightData al verlo", fix: "Importarlo cerrado", count: 1 },
    { code: "ERROR", missing: true, label: "Error al importar", fix: "Revisión manual", count: 0 },
  ],
  by_channel: [{ channel: "MercadoLibre", total: 5000, missing: 1 }, { channel: "Directo", total: 573, missing: 1 }],
  by_store: [{ store: "PLAY ON", missing: 1, channels: { MercadoLibre: 1 } }, { store: "ARROYITO", missing: 1, channels: { Directo: 1 } }],
  rows: [
    { did: "1607321", numero_tracking: "48273856004", origen: "MercadoLibre", cliente: "PLAY ON", tienda: "PLAY ON", estado: "Entregado", first_seen_at: "2026-10-16T16:59:51Z", category: "OAUTH_PENDING", missing: true, decision: "OAUTH_PENDING", ld_delivery_id: null, ml_delivery_id: null, candidate_delivery_id: null, last_error: null },
    { did: "1606613", numero_tracking: "COBRANZA", origen: "Directo", cliente: "ARROYITO", tienda: null, estado: "Entregado", first_seen_at: "2026-10-16T14:44:50Z", category: "CLOSED_AT_SIGHT", missing: true, decision: "SKIPPED_TERMINAL", ld_delivery_id: null, ml_delivery_id: null, candidate_delivery_id: null, last_error: null },
  ],
};

beforeEach(() => {
  mockAuthFetch.mockReset();
  mockAuthFetch.mockImplementation(async () => ({ ok: true, status: 200, json: async () => respuesta }) as any);
});

describe("conciliación", () => {
  test("resumen, categorías con envíos y detalle de faltantes", async () => {
    render(<LightdataReconciliation token="tok" />);
    await waitFor(() => expect(screen.getByText(/5\.571 de 5\.573/)).toBeInTheDocument());
    expect(screen.getByText(/faltan 2/)).toBeInTheDocument();
    expect(screen.queryByText("Error al importar")).toBeNull(); // count 0: no se muestra
    expect(screen.getByText("1607321")).toBeInTheDocument();
    expect(screen.getAllByText("Ya estaba cerrado en LightData al verlo").length).toBeGreaterThan(1); // tabla + detalle
    expect(screen.getByText("sin tienda")).toBeInTheDocument();
    expect(mockAuthFetch.mock.calls[0][0]).toBe("/v2/integrations/lightdata/reconciliation");
  });

  test("el rango elegido va en el pedido", async () => {
    render(<LightdataReconciliation token="tok" />);
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2026-10-16T00:00" } });
    fireEvent.click(screen.getByText("Consultar"));
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(2));
    expect(String(mockAuthFetch.mock.calls[1][0])).toMatch(/\?from=2026-10-16T/);
  });

  test("consulta arma la URL con csv", () => {
    expect(consulta("", "", { format: "csv" })).toBe("/v2/integrations/lightdata/reconciliation?format=csv");
  });
});
