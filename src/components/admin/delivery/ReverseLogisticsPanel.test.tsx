// Logística inversa en la ficha del envío: etapas separadas, guardar,
// historial y cerrado una vez recibido.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ReverseLogisticsPanel from "./ReverseLogisticsPanel";
import { authFetch } from "../../../lib/authFetch";

jest.mock("../../../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const BASE = { ok: true, reverse: { kind: null, note: null, by: null, at: null }, declared: null, received: null, to_verify: false, log: [] };

function serve(get: any, put?: any) {
  const calls: { method: string; body: any }[] = [];
  mockAuthFetch.mockImplementation(async (_path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, body: init.body ? JSON.parse(init.body) : undefined });
    const payload = method === "PUT" ? put : get;
    return { ok: payload?.ok !== false, status: payload?.ok === false ? 409 : 200, json: async () => payload } as any;
  });
  return calls;
}

describe("ReverseLogisticsPanel", () => {
  beforeEach(() => mockAuthFetch.mockReset());

  test("pide un cambio con observación: PUT con tipo y nota, muestra el pedido y el historial", async () => {
    const saved = { ...BASE, changed: true, reverse: { kind: "CAMBIO", note: "remera M", by: "coord1", at: "2026-11-06T12:00:00Z" },
      log: [{ id: 1, prev_kind: null, prev_note: null, kind: "CAMBIO", note: "remera M", actor: "coord1", at: "2026-11-06T12:00:00Z" }] };
    const calls = serve(BASE, saved);
    render(<ReverseLogisticsPanel deliveryId={5} token="t" />);
    expect(await screen.findByText("no declarado")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Guardar" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Tipo de logística inversa"), { target: { value: "CAMBIO" } });
    fireEvent.change(screen.getByLabelText("Observación de logística inversa"), { target: { value: " remera M " } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT")).toBe(true));
    expect(calls.find((c) => c.method === "PUT")!.body).toEqual({ kind: "CAMBIO", note: "remera M" });
    expect(await screen.findByText("Historial (1)")).toBeInTheDocument();
  });

  test("a verificar: lo dice; pedir no equivale a retirado", async () => {
    serve({ ...BASE, reverse: { kind: "RECUPERO", note: "caja", by: "c", at: null }, to_verify: true });
    render(<ReverseLogisticsPanel deliveryId={5} token="t" />);
    expect(await screen.findByText(/A verificar: se entregó y el chofer no declaró/)).toBeInTheDocument();
    expect(screen.getByText("no declarado")).toBeInTheDocument();
  });

  test("ya recibido en el Baúl: sin edición", async () => {
    serve({ ...BASE, reverse: { kind: "CAMBIO", note: null, by: "c", at: null }, received: { closure: "CAMBIO", notes: "x", created_by: "picker", created_at: "2026-11-06T12:00:00Z" } });
    render(<ReverseLogisticsPanel deliveryId={5} token="t" />);
    expect(await screen.findByText(/el pedido no se modifica/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Guardar" })).toBeNull();
  });

  test("error del servidor (409): lo muestra", async () => {
    serve({ ...BASE, reverse: { kind: "CAMBIO", note: null, by: "c", at: null } }, { ok: false, error: "ya se recibió" });
    render(<ReverseLogisticsPanel deliveryId={5} token="t" />);
    fireEvent.change(await screen.findByLabelText("Tipo de logística inversa"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
    expect(await screen.findByText("ya se recibió")).toBeInTheDocument();
  });
});
