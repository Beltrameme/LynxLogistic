// Sistema → Chat interno: solo el Administrador Total lo configura (según
// /v2/chat/admin/me) y lo que manda cada pestaña. Las reglas de permisos las
// prueba el servidor (server/tests/chat-db.integration.test.js); acá, que la
// pantalla no ofrezca lo que el servidor va a rechazar.
import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import ChatConfigPage, { vigencia } from "./ChatConfigPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
// MensajesPage (de donde salen tipos y helpers) usa react-router-dom 7, que no carga en jest.
jest.mock("react-router-dom", () => ({ useSearchParams: () => [new URLSearchParams(""), jest.fn()] }), { virtual: true });

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

function respond(handler: (path: string, opts: any) => any) {
  mockAuthFetch.mockImplementation(async (path: string, opts: any = {}) => {
    const body = handler(path, opts);
    const status = body?.__status ?? 200;
    return { ok: status < 400, status, json: async () => body } as any;
  });
}
const llamadas = (method: string, path: string) =>
  mockAuthFetch.mock.calls.filter(([p, o]: any) => p === path && (o?.method ?? "GET") === method);
const sent = (method: string, path: string, i = 0) => JSON.parse((llamadas(method, path)[i][1] as any).body);

const TOTAL = { ok: true, admin_total: true, is_team: true, can_configure: true };
const ANA = { id: 7, name: "Ana Coordinadora", username: "ana", profile: "COORDINADOR", active: true };
const roles = (team: any[]) => ({ ok: true, roles: { team, broadcast: [], assign: [] }, team_fallback: !team.some((p) => p.active) });

beforeEach(() => {
  (useAuth as jest.Mock).mockReturnValue({ token: "tok" });
  mockAuthFetch.mockReset();
});

test("vigencia en palabras", () => {
  expect(vigencia(null)).toBe("Sin vencimiento");
  expect(vigencia(90)).toBe("90 días");
});

test("sin ser Administrador Total: lo dice y no pide nada más", async () => {
  respond(() => ({ ok: true, admin_total: false, is_team: true, can_configure: false }));
  render(<ChatConfigPage />);
  expect(await screen.findByText("El chat interno lo configura el Administrador Total.")).toBeInTheDocument();
  expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  expect(mockAuthFetch).toHaveBeenCalledTimes(1);
});

test("permisos: equipo vacío avisa que atiende el Administrador Total; se suma y se quita gente", async () => {
  let team: any[] = [];
  respond((path, opts) => {
    if (path === "/v2/chat/admin/me") return TOTAL;
    if (path === "/v2/chat/admin/roles") return roles(team);
    if (path === "/v2/chat/admin/users?q=ana") return { ok: true, users: [ANA] };
    if (path === "/v2/chat/admin/roles/team" && opts.method === "POST") { team = [ANA]; return { ok: true, added: 1 }; }
    if (path === "/v2/chat/admin/roles/team/7" && opts.method === "DELETE") { team = []; return { ok: true, removed: 1 }; }
    throw new Error(`inesperado ${path}`);
  });
  render(<ChatConfigPage />);
  expect(await screen.findByText(/hoy atiende el Administrador Total/)).toBeInTheDocument();
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Permisos", "Asignaciones", "Vencimiento", "Archivo"]);

  fireEvent.change(screen.getByLabelText("Buscar usuario"), { target: { value: "ana" } });
  fireEvent.click(screen.getAllByText("Buscar")[0]);
  fireEvent.click(await screen.findByText("+ Ana Coordinadora"));
  expect(await screen.findByText("Ana Coordinadora ahora es parte del equipo interno.")).toBeInTheDocument();
  expect(sent("POST", "/v2/chat/admin/roles/team")).toEqual({ user_ids: [7] });
  expect(screen.queryByText(/hoy atiende el Administrador Total/)).not.toBeInTheDocument();
  expect(screen.getByText("Ana Coordinadora ✓")).toBeInTheDocument();

  fireEvent.click(screen.getByLabelText("Quitar a Ana Coordinadora"));
  expect(await screen.findByText("Ana Coordinadora salió del equipo interno.")).toBeInTheDocument();
  expect(llamadas("DELETE", "/v2/chat/admin/roles/team/7")).toHaveLength(1);
});

test("permisos: alguien dado de baja figura como tal", async () => {
  respond((path) => {
    if (path === "/v2/chat/admin/me") return TOTAL;
    if (path === "/v2/chat/admin/roles") return roles([{ ...ANA, active: false }]);
    throw new Error(`inesperado ${path}`);
  });
  render(<ChatConfigPage />);
  expect(await screen.findByText("dado de baja")).toBeInTheDocument();
  expect(screen.getByText(/hoy atiende el Administrador Total/)).toBeInTheDocument();
});

test("vencimiento: por tipo de charla, en días o sin vencimiento", async () => {
  respond((path, opts) => {
    if (path === "/v2/chat/admin/me") return TOTAL;
    if (path === "/v2/chat/admin/roles") return roles([]);
    if (path === "/v2/chat/admin/settings" && (opts.method ?? "GET") === "GET") {
      return { ok: true, retention_days: { driver: 365, store: 365, direct: 365 }, retention_default_days: 365, retention_max_days: 3650 };
    }
    if (path === "/v2/chat/admin/settings" && opts.method === "PUT") {
      return { ok: true, retention_days: { driver: 30, store: 365, direct: null }, retention_default_days: 365, retention_max_days: 3650 };
    }
    throw new Error(`inesperado ${path}`);
  });
  render(<ChatConfigPage />);
  fireEvent.click(await screen.findByRole("tab", { name: "Vencimiento" }));
  fireEvent.change(await screen.findByLabelText("Chats de choferes: días"), { target: { value: "30" } });
  fireEvent.click(screen.getByLabelText("Charlas de a uno: vencen"));
  expect(screen.getByLabelText("Charlas de a uno: días")).toBeDisabled();
  fireEvent.click(screen.getByText("Guardar"));
  expect(await screen.findByText("Vencimiento guardado.")).toBeInTheDocument();
  expect(sent("PUT", "/v2/chat/admin/settings")).toEqual({ retention_days: { driver: 30, store: 365, direct: null } });
  expect(screen.getByText(/hoy: Sin vencimiento/)).toBeInTheDocument();
});

test("archivo: lista lo vencido y abre sus mensajes", async () => {
  respond((path) => {
    if (path === "/v2/chat/admin/me") return TOTAL;
    if (path === "/v2/chat/admin/roles") return roles([]);
    if (path === "/v2/chat/admin/archive") return { ok: true, conversations: [{ id: 3, kind: "driver", title: "Juan Pérez", archived: 4, last_at: "2025-10-01T12:00:00Z" }] };
    if (path === "/v2/chat/admin/archive/conversations/3/messages") {
      return { ok: true, messages: [{ id: 1, kind: "handoff", body: "¿Me pagan el extra?", created_at: "2025-10-01T12:00:00Z", archived_at: "2026-10-01T00:00:00Z", author_name: "Juan Pérez" }] };
    }
    throw new Error(`inesperado ${path}`);
  });
  render(<ChatConfigPage />);
  fireEvent.click(await screen.findByRole("tab", { name: "Archivo" }));
  expect(await screen.findByText("Juan Pérez")).toBeInTheDocument();
  expect(screen.getByText("Chats de choferes")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Ver"));
  expect(await screen.findByText("¿Me pagan el extra?")).toBeInTheDocument();
  expect(await screen.findByText(/Derivado por el asistente/)).toBeInTheDocument();
});

const asig = (over: any = {}) => ({
  ok: true,
  people: [{ id: 7, name: "Ana Coordinadora", username: "ana", profile: "COORDINADOR", stores: [], zones: [], drivers: [], ...over }],
  unassigned: { chats: [{ conversation_id: 30, kind: "driver", id: 81, name: "Juan Chofer", last_message_at: "2026-11-10T12:00:00Z" }], stores: 12, drivers: 40 },
});

test("permisos: quién carga asignaciones se suma aparte del equipo", async () => {
  let assign: any[] = [];
  respond((path, opts) => {
    if (path === "/v2/chat/admin/me") return TOTAL;
    if (path === "/v2/chat/admin/roles") return { ...roles([ANA]), roles: { team: [ANA], broadcast: [], assign } };
    if (path === "/v2/chat/admin/users?q=ana") return { ok: true, users: [ANA] };
    if (path === "/v2/chat/admin/roles/assign" && opts.method === "POST") { assign = [ANA]; return { ok: true, added: 1 }; }
    throw new Error(`inesperado ${path}`);
  });
  render(<ChatConfigPage />);
  expect(await screen.findByText("Cargan asignaciones")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Buscar usuario para asignaciones"), { target: { value: "ana" } });
  fireEvent.click(screen.getAllByText("Buscar")[1]);
  fireEvent.click(await screen.findByText("+ Ana Coordinadora"));
  expect(await screen.findByText("Ana Coordinadora ahora puede cargar asignaciones.")).toBeInTheDocument();
  expect(sent("POST", "/v2/chat/admin/roles/assign")).toEqual({ user_ids: [7] });
});

test("asignaciones: quien solo carga asignaciones ve esa pestaña; asigna una zona, la quita y asigna lo que no tiene a nadie", async () => {
  let data: any = asig();
  respond((path, opts) => {
    if (path === "/v2/chat/admin/me") return { ok: true, admin_total: false, is_team: true, can_configure: false, can_assign: true };
    if (path === "/v2/chat/admin/assignments") return data;
    if (path.startsWith("/v2/chat/admin/assignments/options?type=zone")) return { ok: true, options: [{ id: 5, name: "Palermo", drivers: 3, stores: 1 }] };
    if (path === "/v2/chat/admin/assignments/7" && opts.method === "PUT") {
      const b = JSON.parse(opts.body);
      if (b.zone_ids) data = asig({ zones: b.zone_ids.map((id: number) => ({ id, name: "Palermo", drivers: 3, stores: 1 })) });
      if (b.driver_ids) data = { ...asig({ drivers: [{ id: 81, user_id: 50, name: "Juan Chofer", active: true }] }), unassigned: { chats: [], stores: 12, drivers: 39 } };
      return data;
    }
    throw new Error(`inesperado ${path}`);
  });
  render(<ChatConfigPage />);
  expect(await screen.findByText("Sin asignar")).toBeInTheDocument();
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Asignaciones"]);
  expect(screen.getByText(/12 tiendas activas y 40 choferes activos/)).toBeInTheDocument();

  fireEvent.click(screen.getByText("Asignar"));
  fireEvent.click(await screen.findByText("+ Palermo · 3 choferes · 1 tienda"));
  expect(await screen.findByText("Se asignó Palermo a Ana Coordinadora.")).toBeInTheDocument();
  expect(sent("PUT", "/v2/chat/admin/assignments/7")).toEqual({ zone_ids: [5] });

  fireEvent.click(screen.getByLabelText("Quitar Palermo a Ana Coordinadora"));
  expect(await screen.findByText("Se le quitó Palermo a Ana Coordinadora.")).toBeInTheDocument();
  expect(sent("PUT", "/v2/chat/admin/assignments/7", 1)).toEqual({ zone_ids: [] });

  fireEvent.change(screen.getByLabelText("Asignar Juan Chofer"), { target: { value: "7" } });
  expect(await screen.findByText("Se asignó Juan Chofer a Ana Coordinadora.")).toBeInTheDocument();
  expect(sent("PUT", "/v2/chat/admin/assignments/7", 2)).toEqual({ driver_ids: [81] });
  expect(screen.getByText("Ningún chat sin asignar tiene mensajes.")).toBeInTheDocument();
});
