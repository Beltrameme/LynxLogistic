// Sistema → Sugerencias y errores: lista por estado, detalle con captura,
// cambio de estado y nota. Mismo patrón de mocks que LightdataMonitorPage.test.tsx.
import React from "react";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import FeedbackPage, { quien } from "./FeedbackPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const report = (over: any = {}) => ({
  id: 1, kind: "ERROR", message: "No carga el mapa de recorridos", page: "/admin/recorridos", viewport: "1280x800",
  user_agent: "Chrome", user_id: 9, username: "jperez", rol: "DRIVER", full_name: "Juan Pérez",
  has_screenshot: false, status: "NUEVO", admin_note: null, updated_by: null, updated_at: null,
  created_at: "2026-10-23T12:00:00Z", ...over,
});

function respond(handler: (path: string, opts: any) => any) {
  mockAuthFetch.mockImplementation(async (path: string, opts: any = {}) => {
    const body = handler(path, opts);
    const status = body?.__status ?? 200;
    return { ok: status < 400, status, json: async () => body, blob: async () => new Blob(["x"], { type: "image/png" }) } as any;
  });
}

beforeEach(() => {
  (useAuth as jest.Mock).mockReturnValue({ token: "tok" });
  mockAuthFetch.mockReset();
  (global as any).URL.createObjectURL = jest.fn(() => "blob:captura");
  (global as any).URL.revokeObjectURL = jest.fn();
});

test("quién: nombre y rol, o el usuario si no hay nombre", () => {
  expect(quien({ full_name: "Juan Pérez", username: "jperez", rol: "DRIVER" })).toBe("Juan Pérez · Chofer");
  expect(quien({ full_name: null, username: "tienda1", rol: "SELLER" })).toBe("tienda1 · Tienda");
  expect(quien({ full_name: null, username: null, rol: null })).toBe("Usuario borrado");
});

test("arranca en Nuevos con contadores, filtra por tipo y muestra vacío", async () => {
  respond((path) =>
    path.includes("kind=SUGERENCIA")
      ? { ok: true, reports: [], counts: { NUEVO: 1, RESUELTO: 4 } }
      : { ok: true, reports: [report()], counts: { NUEVO: 1, RESUELTO: 4 } }
  );
  render(<FeedbackPage />);
  expect(await screen.findByText("Juan Pérez · Chofer")).toBeInTheDocument();
  expect(mockAuthFetch.mock.calls[0][0]).toBe("/v2/feedback?status=NUEVO");
  expect(screen.getByRole("button", { name: "Nuevos (1)" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Resueltos (4)" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Todos (5)" })).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Tipo"), { target: { value: "SUGERENCIA" } });
  expect(await screen.findByText("No hay reportes nuevos.")).toBeInTheDocument();
  expect(mockAuthFetch.mock.calls[mockAuthFetch.mock.calls.length - 1][0]).toBe("/v2/feedback?status=NUEVO&kind=SUGERENCIA");
});

test("abrir un reporte muestra el detalle y la captura; resolverlo lo saca de Nuevos", async () => {
  respond((path, opts) => {
    if (path.endsWith("/screenshot")) return {};
    if (opts.method === "PATCH") return { ok: true, report: { id: 1, ...JSON.parse(opts.body), updated_by: "admin" } };
    return { ok: true, reports: [report({ has_screenshot: true })], counts: { NUEVO: 1 } };
  });
  render(<FeedbackPage />);
  fireEvent.click(await screen.findByText("Juan Pérez · Chofer"));
  expect(await screen.findByAltText("Captura del reporte 1")).toHaveAttribute("src", "blob:captura");
  expect(screen.getByText(/Pantalla: \/admin\/recorridos · ventana 1280x800/)).toBeInTheDocument();
  expect(screen.getByText("Navegador: Chrome")).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Nota interna"), { target: { value: "Era la conexión" } });
  fireEvent.click(screen.getByRole("button", { name: "Marcar resuelto" }));
  await waitFor(() => expect(screen.queryByText("Juan Pérez · Chofer")).toBeNull());
  const patch = mockAuthFetch.mock.calls.find((c: any) => c[1]?.method === "PATCH") as any;
  expect(patch[0]).toBe("/v2/feedback/1");
  expect(JSON.parse(patch[1].body)).toEqual({ status: "RESUELTO", admin_note: "Era la conexión" });
  expect(screen.getByRole("button", { name: "Nuevos (0)" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Resueltos (1)" })).toBeInTheDocument();
});

test("guardar solo la nota deja el reporte en la lista", async () => {
  respond((path, opts) =>
    opts.method === "PATCH"
      ? { ok: true, report: { id: 1, status: "NUEVO", admin_note: "Lo miro mañana" } }
      : { ok: true, reports: [report()], counts: { NUEVO: 1 } }
  );
  render(<FeedbackPage />);
  fireEvent.click(await screen.findByText("Juan Pérez · Chofer"));
  fireEvent.change(screen.getByLabelText("Nota interna"), { target: { value: "Lo miro mañana" } });
  fireEvent.click(screen.getByRole("button", { name: "Guardar nota" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Guardar nota" })).toBeNull());
  expect(screen.getByText("Juan Pérez · Chofer")).toBeInTheDocument();
});

test("error del servidor al listar", async () => {
  respond(() => ({ __status: 403, ok: false, error: "Acceso denegado" }));
  render(<FeedbackPage />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Acceso denegado");
});

// Auditoría (24-oct): al pasar rápido de una pestaña a otra, la respuesta de
// la anterior podía llegar última y quedar en pantalla.
test("cambiar de pestaña rápido: la respuesta vieja que llega tarde no pisa la nueva", async () => {
  const pendientes: Record<string, (body: any) => void> = {};
  mockAuthFetch.mockImplementation((path: string) => new Promise((resolve) => {
    pendientes[path] = (body) => resolve({ ok: true, status: 200, json: async () => body } as any);
  }));
  render(<FeedbackPage />);
  await waitFor(() => expect(pendientes["/v2/feedback?status=NUEVO"]).toBeDefined());
  fireEvent.click(screen.getByRole("button", { name: /^Resueltos/ }));
  await waitFor(() => expect(pendientes["/v2/feedback?status=RESUELTO"]).toBeDefined());

  pendientes["/v2/feedback?status=RESUELTO"]({ ok: true, reports: [report({ id: 2, full_name: "Resuelto Reciente", status: "RESUELTO" })], counts: { RESUELTO: 1 } });
  expect(await screen.findByText(/Resuelto Reciente/)).toBeInTheDocument();
  await act(async () => {
    pendientes["/v2/feedback?status=NUEVO"]({ ok: true, reports: [report({ full_name: "Nuevo Viejo" })], counts: { NUEVO: 1 } });
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(screen.queryByText(/Nuevo Viejo/)).toBeNull();
  expect(screen.getByText(/Resuelto Reciente/)).toBeInTheDocument();
});
