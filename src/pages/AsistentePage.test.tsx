// Sistema → Asistente: material del asistente editable (solo Administrador
// Total): borrador, publicar con confirmación, probar con lo que se edita y
// restaurar. Mismo patrón de mocks que FeedbackPage.test.tsx.
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import AsistentePage, { materialChars, titleFromMarkdown } from "./AsistentePage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const DOCS = [
  { title: "Turbo", body: "Tocá «Acepto».", enabled: true },
  { title: "Colectas", body: "Tocá «Llegué».", enabled: true },
];
const files = () => ({
  id: null, status: "files", documents: DOCS.map((d) => ({ ...d })), note: null,
  updated_by: null, updated_at: null, published_by: null, published_at: null,
});

// El handler recibe la ruta sin la consulta y el público (?audience=, chofer si no viene).
const sinQuery = (p: string) => p.split("?")[0];
const audienceDe = (p: string) => new URLSearchParams(p.split("?")[1] ?? "").get("audience") ?? "chofer";
function respond(handler: (path: string, opts: any, audience: string) => any) {
  mockAuthFetch.mockImplementation(async (path: string, opts: any = {}) => {
    const body = handler(sinQuery(path), opts, audienceDe(path));
    const status = body?.__status ?? 200;
    return { ok: status < 400, status, json: async () => body } as any;
  });
}
const llamadas = (method: string, path: string) =>
  mockAuthFetch.mock.calls.filter(([p, o]: any) => sinQuery(p) === path && (o?.method ?? "GET") === method);

beforeEach(() => {
  (useAuth as jest.Mock).mockReturnValue({ token: "tok", permissions: ["asistente.gestionar"] });
  mockAuthFetch.mockReset();
});

test("cuentas: tamaño del material como lo arma el servidor y título de un .md", () => {
  // 25 de <material> + por documento 35 + título + texto, separados por 2.
  expect(materialChars([{ title: "T", body: "abc", enabled: true }])).toBe(25 + 35 + 1 + 3);
  expect(materialChars([{ title: "T", body: "abc", enabled: true }, { title: "U", body: "d", enabled: true }])).toBe(25 + 39 + 37 + 2);
  expect(materialChars([{ title: "T", body: "abc", enabled: false }])).toBe(25);
  expect(titleFromMarkdown("intro\n# Instructivo de Turbo\n\ntexto", "x.md")).toBe("Instructivo de Turbo");
  expect(titleFromMarkdown("sin título", "preguntas-frecuentes.md")).toBe("preguntas-frecuentes");
});

test("si no es Administrador Total no carga nada y lo dice", () => {
  (useAuth as jest.Mock).mockReturnValue({ token: "tok", permissions: ["tiendas.gestionar"] });
  render(<AsistentePage />);
  expect(screen.getByText(/Solo el Administrador Total/)).toBeInTheDocument();
  expect(mockAuthFetch).not.toHaveBeenCalled();
});

test("arranca con el material inicial; editar y guardar crea el borrador", async () => {
  respond((path, opts) => {
    if (path === "/v2/assistant/admin/material") return { ok: true, published: files(), draft: null, stats: { published: { chars: 9000 } } };
    if (path === "/v2/assistant/admin/material/versions") return { ok: true, versions: [] };
    if (path === "/v2/assistant/admin/material/draft" && opts.method === "PUT") {
      const sent = JSON.parse(opts.body);
      return { ok: true, draft: { ...files(), id: 3, status: "draft", documents: sent.documents, note: sent.note, updated_by: "lean", updated_at: "2026-11-05T22:00:00Z" } };
    }
    return { __status: 404, ok: false };
  });
  render(<AsistentePage />);
  expect(await screen.findByText(/el material inicial que vino con el sistema/)).toBeInTheDocument();
  expect(screen.getByText(/Todavía no se publicó ninguna versión/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Guardar borrador" })).toBeDisabled();

  fireEvent.change(screen.getByLabelText("Texto del documento"), { target: { value: "Tocá «Acepto» antes de un minuto." } });
  expect(screen.getByText("Cambios sin guardar")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Guardar borrador" }));

  expect(await screen.findByText("Borrador guardado.")).toBeInTheDocument();
  const [, opts] = llamadas("PUT", "/v2/assistant/admin/material/draft")[0] as any;
  expect(JSON.parse(opts.body).documents[0]).toEqual({ title: "Turbo", body: "Tocá «Acepto» antes de un minuto.", enabled: true });
  expect(screen.getByText("Borrador")).toBeInTheDocument();
  expect(screen.queryByText("Cambios sin guardar")).not.toBeInTheDocument();
});

test("publicar pide confirmar; al confirmar publica y lista la versión", async () => {
  let publicado = false;
  respond((path, opts) => {
    if (path === "/v2/assistant/admin/material") {
      return { ok: true, published: files(), draft: { ...files(), id: 4, status: "draft", updated_at: "2026-11-05T22:00:00Z" }, stats: { published: { chars: 9000 } } };
    }
    if (path === "/v2/assistant/admin/material/versions") {
      return { ok: true, versions: publicado ? [{ id: 4, status: "published", note: null, published_by: "lean", published_at: "2026-11-05T22:10:00Z", documents: 2, active: 2 }] : [] };
    }
    if (path === "/v2/assistant/admin/material/publish") {
      publicado = true;
      return { ok: true, published: { ...files(), id: 4, status: "published", published_by: "lean", published_at: "2026-11-05T22:10:00Z" } };
    }
    return { __status: 404, ok: false };
  });
  render(<AsistentePage />);
  fireEvent.click(await screen.findByRole("button", { name: "Publicar" }));
  expect(llamadas("POST", "/v2/assistant/admin/material/publish")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Confirmar publicación" }));
  expect(await screen.findByText(/Publicado\. El asistente responde con este material/)).toBeInTheDocument();
  expect(screen.getByText(/Publicado: versión 4/)).toBeInTheDocument();
  expect(await screen.findByText("En uso")).toBeInTheDocument();
});

test("probar manda lo que se está editando y muestra la respuesta", async () => {
  respond((path, opts) => {
    if (path === "/v2/assistant/admin/material") return { ok: true, published: files(), draft: null, stats: { published: { chars: 9000 } } };
    if (path === "/v2/assistant/admin/material/versions") return { ok: true, versions: [] };
    if (path === "/v2/assistant/admin/material/test") {
      return { ok: true, answer: "Eso lo resuelve coordinación.", escalated: true, latency_ms: 1400, model: "claude-haiku-5-5" };
    }
    return { __status: 404, ok: false };
  });
  render(<AsistentePage />);
  await screen.findByText(/que vino con el sistema/);
  fireEvent.click(screen.getByText("Colectas"));
  fireEvent.click(screen.getByRole("checkbox"));
  fireEvent.change(screen.getByLabelText("Pregunta de prueba"), { target: { value: "¿cuánto me pagan?" } });
  fireEvent.click(screen.getByRole("button", { name: "Probar" }));
  expect(await screen.findByText("Eso lo resuelve coordinación.")).toBeInTheDocument();
  expect(screen.getByText("Deriva a coordinación")).toBeInTheDocument();
  const [, opts] = llamadas("POST", "/v2/assistant/admin/material/test")[0] as any;
  const sent = JSON.parse(opts.body);
  expect(sent.question).toBe("¿cuánto me pagan?");
  expect(sent.documents[1]).toEqual({ title: "Colectas", body: "Tocá «Llegué».", enabled: false });
  await waitFor(() => expect(screen.getByText(/1 de 2 documentos activos/)).toBeInTheDocument());
});

test("la solapa de internos carga su material y guarda a quién deriva", async () => {
  const interno = { ...files(), documents: [{ title: "El panel", body: "Menú a la izquierda.", enabled: true }] };
  respond((path, opts, audience) => {
    if (path === "/v2/assistant/admin/material") {
      return { ok: true, published: audience === "interno" ? interno : files(), draft: null, stats: { published: { chars: 9000 } } };
    }
    if (path === "/v2/assistant/admin/material/versions") return { ok: true, versions: [] };
    if (path === "/v2/assistant/admin/derivacion" && opts.method === "PUT") {
      return { ok: true, user_ids: JSON.parse(opts.body).user_ids, admin_totals: [{ id: 5, name: "Nico" }, { id: 7, name: "Lautaro" }] };
    }
    if (path === "/v2/assistant/admin/derivacion") return { ok: true, user_ids: [], admin_totals: [{ id: 5, name: "Nico" }, { id: 7, name: "Lautaro" }] };
    return { __status: 404, ok: false };
  });
  render(<AsistentePage />);
  await screen.findByText("Turbo");
  expect(screen.queryByText("A quién deriva")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("tab", { name: "Usuarios internos" }));
  expect(await screen.findByText("El panel")).toBeInTheDocument();
  expect(mockAuthFetch.mock.calls.some(([p]: any) => p === "/v2/assistant/admin/material?audience=interno")).toBe(true);
  expect(await screen.findByText("Deriva a todos los Administradores Totales.")).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Lautaro"));
  fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
  expect(await screen.findByText("Deriva a 1 persona.")).toBeInTheDocument();
  const [, opts] = llamadas("PUT", "/v2/assistant/admin/derivacion")[0] as any;
  expect(JSON.parse(opts.body)).toEqual({ user_ids: [7] });
});
