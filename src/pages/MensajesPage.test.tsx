// Operación → Mensajes: bandeja del chat interno (con el filtro por tipo y
// quién está en línea), charla abierta (leer, marcar leído, enviar, ver
// anteriores) y «Nueva charla»: con alguien del equipo (directorio) o, para el
// equipo interno, con un chofer. Mismo patrón de mocks que AsistentePage.test.tsx.
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import MensajesPage, { mergeMessages } from "./MensajesPage";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../lib/authFetch", () => ({ authFetch: jest.fn() }));
// Como en el resto del repo: react-router-dom 7 no carga en jest. ?c= se arma por prueba.
let mockSearch = "";
jest.mock("react-router-dom", () => ({ useSearchParams: () => [new URLSearchParams(mockSearch), jest.fn()] }), { virtual: true });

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

const conv = (over: any = {}) => ({
  id: 11, kind: "driver", role: "team", title: "Juan Pérez", subject: { id: 50, name: "Juan Pérez" }, store: null, can_write: true,
  last_message: { id: 3, body: "Ya llegué", author_name: "Juan Pérez", created_at: "2026-11-06T12:00:00Z" }, unread: 2, ...over,
});
const msg = (id: number, over: any = {}) => ({
  id, kind: "text", body: `m${id}`, created_at: "2026-11-06T12:00:00Z", author: { id: 50, name: "Juan Pérez" }, mine: false, from_team: false, ...over,
});
const inbox = (over: any = {}) => ({ ok: true, conversations: [conv()], is_team: true, unread_total: 2, ...over });

beforeEach(() => {
  (useAuth as jest.Mock).mockReturnValue({ token: "tok" });
  mockAuthFetch.mockReset();
  mockSearch = "";
});
// jsdom no implementa scrollIntoView (navegar a un mensaje citado lo usa).
beforeAll(() => { (Element.prototype as any).scrollIntoView = jest.fn(); });

test("mergeMessages junta páginas sin repetir y en orden", () => {
  const a = [msg(3), msg(1)] as any;
  const b = [msg(2), msg(3, { body: "nuevo" })] as any;
  expect(mergeMessages(a, b).map((m) => [m.id, m.body])).toEqual([[1, "m1"], [2, "m2"], [3, "nuevo"]]);
});

test("mergeMessages: la disponibilidad de una cita respeta la vuelta de polling más nueva, nunca una copia vieja", () => {
  const vieja = [msg(5, { reply_to: { id: 1, available: true, author_id: 50, author_name: "Juan", kind: "text", body: "hola" } })] as any;
  const nueva = [msg(5, { reply_to: { id: 1, available: false } })] as any;
  // «vieja» se procesa primero (como `older`), «nueva» después (como la
  // última página del polling): la última pisa a la primera.
  const resultado = mergeMessages(vieja, nueva);
  expect(resultado).toHaveLength(1);
  expect(resultado[0].reply_to).toEqual({ id: 1, available: false });
});

test("mergeMessages: no disponible gana sin importar el orden (contenido viejo en memoria nunca tapa un «no disponible» más fresco)", () => {
  const conContenido = { id: 1, available: true, author_id: 50, author_name: "Juan", kind: "text" as const, body: "hola" };
  const sinDisponibilidad = { id: 1, available: false } as const;

  // Caso A: lo nuevo (sin disponibilidad) se procesa DESPUÉS de lo viejo.
  const a = mergeMessages([msg(5, { reply_to: conContenido })], [msg(5, { reply_to: sinDisponibilidad })]);
  expect(a[0].reply_to).toEqual(sinDisponibilidad);

  // Caso B: el orden se invierte (lo que ya dijo «no disponible» llega
  // primero, lo viejo con contenido llega después, como si `older` se
  // procesara al final) — igual gana el «no disponible», nunca el contenido.
  const b = mergeMessages([msg(5, { reply_to: sinDisponibilidad })], [msg(5, { reply_to: conContenido })]);
  expect(b[0].reply_to).toEqual(sinDisponibilidad);
});

test("sin charlas: invita a escribirle a alguien del equipo (y a un chofer solo al equipo interno)", async () => {
  respond(() => inbox({ conversations: [], is_team: false, unread_total: 0 }));
  const { unmount } = render(<MensajesPage />);
  expect(await screen.findByText("Todavía no hay charlas. Tocá «Nueva charla» para escribirle a alguien del equipo.")).toBeInTheDocument();
  expect(screen.getByText("Nueva charla")).toBeInTheDocument();
  unmount();
  respond(() => inbox({ conversations: [], is_team: true, unread_total: 0 }));
  render(<MensajesPage />);
  expect(await screen.findByText(/para escribirle a alguien del equipo, a un chofer o a una tienda\./)).toBeInTheDocument();
});

test("abrir una charla: muestra los mensajes, marca leído y envía", async () => {
  respond((path, opts) => {
    if (path === "/v2/chat/inbox") return inbox();
    if (path === "/v2/chat/conversations/11/messages" && (opts.method ?? "GET") === "GET") {
      return { ok: true, conversation: conv(), messages: [msg(2), msg(3, { kind: "handoff", body: "Pregunta al asistente: ¿y el Turbo?" })], has_more: false };
    }
    if (path === "/v2/chat/conversations/11/read") return { ok: true, last_read_message_id: 3 };
    if (path === "/v2/chat/conversations/11/messages" && opts.method === "POST") {
      return { ok: true, message: { id: 4, kind: "text", body: "Dale, ahí voy", created_at: "2026-11-06T12:05:00Z", mine: true, from_team: true } };
    }
    throw new Error(`inesperado ${path}`);
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Juan Pérez"));
  expect(await screen.findByText("m2")).toBeInTheDocument();
  expect(screen.getByText("Derivado por el asistente")).toBeInTheDocument();
  await waitFor(() => expect(llamadas("POST", "/v2/chat/conversations/11/read")).toHaveLength(1));
  expect(JSON.parse((llamadas("POST", "/v2/chat/conversations/11/read")[0][1] as any).body)).toEqual({ message_id: 3 });

  fireEvent.change(screen.getByLabelText("Mensaje"), { target: { value: "  Dale, ahí voy " } });
  fireEvent.keyDown(screen.getByLabelText("Mensaje"), { key: "Enter" });
  await waitFor(() => expect((screen.getByLabelText("Mensaje") as HTMLTextAreaElement).value).toBe(""));
  expect(screen.getByText("Dale, ahí voy")).toBeInTheDocument();
  expect(llamadas("POST", "/v2/chat/conversations/11/messages")).toHaveLength(1);
  expect(JSON.parse((llamadas("POST", "/v2/chat/conversations/11/messages")[0][1] as any).body)).toEqual({ body: "Dale, ahí voy" });
});

test("ver anteriores pide la página con before=; si no se puede escribir no hay caja de texto", async () => {
  const news = conv({ id: 12, title: "Avisos", subject: null, can_write: false });
  respond((path) => {
    if (path === "/v2/chat/inbox") return inbox({ conversations: [news] });
    if (path === "/v2/chat/conversations/12/messages") return { ok: true, conversation: news, messages: [msg(60), msg(61)], has_more: true };
    if (path === "/v2/chat/conversations/12/messages?before=60") return { ok: true, conversation: news, messages: [msg(10)], has_more: false };
    if (path === "/v2/chat/conversations/12/read") return { ok: true };
    throw new Error(`inesperado ${path}`);
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Avisos"));
  expect(await screen.findByText("m61")).toBeInTheDocument();
  expect(screen.queryByLabelText("Mensaje")).not.toBeInTheDocument();
  expect(screen.getByText("En esta charla no podés escribir.")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Ver anteriores"));
  expect(await screen.findByText("m10")).toBeInTheDocument();
  expect(screen.queryByText("Ver anteriores")).not.toBeInTheDocument();
});

test("nueva charla: el equipo busca un chofer y abre su charla; si ya hay charla la abre sin crear otra", async () => {
  respond((path, opts) => {
    if (path === "/v2/chat/inbox") return inbox({ conversations: [] });
    if (path === "/v2/chat/people?q=") return { ok: true, people: [] };
    if (path === "/v2/chat/drivers?q=") {
      return { ok: true, drivers: [{ id: 50, name: "Juan Pérez", conversation_id: null }, { id: 51, name: "Ana Gómez", conversation_id: 99 }] };
    }
    if (path === "/v2/chat/drivers?q=juan") return { ok: true, drivers: [{ id: 50, name: "Juan Pérez", conversation_id: null }] };
    if (path === "/v2/chat/drivers/50/conversation" && opts.method === "POST") return { ok: true, conversation_id: 11 };
    if (path === "/v2/chat/conversations/11/messages") return { ok: true, conversation: conv({ last_message: null, unread: 0 }), messages: [], has_more: false };
    throw new Error(`inesperado ${path}`);
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Nueva charla"));
  fireEvent.click(screen.getByText("Con un chofer"));
  expect(await screen.findByText("Ana Gómez")).toBeInTheDocument();
  expect(screen.getByText("ya hay charla")).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Buscar chofer"), { target: { value: "juan" } });
  await waitFor(() => expect(screen.queryByText("Ana Gómez")).not.toBeInTheDocument());
  fireEvent.click(await screen.findByText("Juan Pérez"));
  expect(await screen.findByText("Todavía no hay mensajes.")).toBeInTheDocument();
  expect(llamadas("POST", "/v2/chat/drivers/50/conversation")).toHaveLength(1);
});

test("nueva charla con alguien del equipo: directorio con quién está en línea; abre o crea la charla de a uno", async () => {
  const persona = (over: any) => ({ id: 7, name: "Ana Coordinadora", profile: "COORDINADOR", online: true, conversation_id: null, ...over });
  respond((path, opts) => {
    if (path === "/v2/chat/inbox") return inbox({ conversations: [], is_team: false });
    if (path === "/v2/chat/people?q=") return { ok: true, people: [persona({}), persona({ id: 8, name: "Pedro Picker", profile: "PICKER", online: false, conversation_id: 30 })] };
    if (path === "/v2/chat/direct" && opts.method === "POST") return { ok: true, conversation_id: 31 };
    if (path === "/v2/chat/conversations/31/messages") {
      return { ok: true, conversation: conv({ id: 31, kind: "direct", role: "member", title: "Ana Coordinadora", subject: null, last_message: null, unread: 0 }), messages: [], has_more: false };
    }
    throw new Error(`inesperado ${path}`);
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Nueva charla"));
  expect(screen.queryByText("Con un chofer")).not.toBeInTheDocument();
  expect(await screen.findByText("Ana Coordinadora")).toBeInTheDocument();
  expect(screen.getByText("Coordinación · en línea")).toBeInTheDocument();
  expect(screen.getByText("Picker · ya hay charla")).toBeInTheDocument();
  expect(screen.getAllByLabelText("en línea")).toHaveLength(1);
  fireEvent.click(screen.getByText("Ana Coordinadora"));
  expect(await screen.findByText("Todavía no hay mensajes.")).toBeInTheDocument();
  expect(JSON.parse((llamadas("POST", "/v2/chat/direct")[0][1] as any).body)).toEqual({ user_id: 7 });
});

test("bandeja: filtro por tipo y punto de en línea en las charlas de a uno", async () => {
  const directa = conv({ id: 12, kind: "direct", role: "member", title: "Ana Coordinadora", subject: null, other: { id: 7, name: "Ana Coordinadora", online: true },
    last_message: { id: 9, body: "¿Pasás por el depósito?", author_name: "Ana Coordinadora", created_at: "2026-11-06T12:00:00Z" }, unread: 0 });
  respond(() => inbox({ conversations: [conv(), directa] }));
  render(<MensajesPage />);
  expect(await screen.findByText("Ana Coordinadora")).toBeInTheDocument();
  expect(screen.getByLabelText("en línea")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Personas"));
  expect(screen.queryByText("Juan Pérez")).not.toBeInTheDocument();
  expect(screen.getByText("Ana Coordinadora")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Choferes"));
  expect(screen.getByText("Juan Pérez")).toBeInTheDocument();
  expect(screen.queryByText("Ana Coordinadora")).not.toBeInTheDocument();
});

test("si la bandeja trae un mensaje más nuevo, la charla abierta se pide en el acto (sin esperar los 5 s)", async () => {
  let ultimo = 3;
  let pedidos = 0;
  respond((path) => {
    if (path === "/v2/chat/inbox") return inbox({ conversations: [conv({ last_message: { id: ultimo, body: "x", author_name: "Juan Pérez", created_at: "2026-11-06T12:00:00Z" } })] });
    if (path === "/v2/chat/conversations/11/messages") {
      pedidos += 1;
      // El 4 llega al servidor justo después del primer pedido de la charla.
      const out = { ok: true, conversation: conv(), messages: [msg(2), msg(3)].concat(pedidos > 1 ? [msg(4)] : []), has_more: false };
      ultimo = 4;
      return out;
    }
    if (path === "/v2/chat/conversations/11/read") return { ok: true };
    throw new Error(`inesperado ${path}`);
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Juan Pérez"));
  expect(await screen.findByText("m3")).toBeInTheDocument();
  // marcar leído recarga la bandeja → ve el 4 → la charla se pide de nuevo.
  expect(await screen.findByText("m4")).toBeInTheDocument();
  expect(pedidos).toBe(2);
});

test("nueva charla con una tienda (equipo): busca por nombre o número, muestra sus sellers y abre su chat", async () => {
  respond((path, opts) => {
    if (path === "/v2/chat/inbox") return inbox({ conversations: [] });
    if (path === "/v2/chat/people?q=") return { ok: true, people: [] };
    if (path.startsWith("/v2/chat/stores?q=")) {
      return { ok: true, stores: [{ id: 772, name: "QA-LT Tienda", conversation_id: null, sellers: 2 }, { id: 9, name: "Kiosco Sol", conversation_id: 40, sellers: 0 }] };
    }
    if (path === "/v2/chat/stores/772/conversation" && opts.method === "POST") return { ok: true, conversation_id: 41 };
    if (path === "/v2/chat/conversations/41/messages") {
      return { ok: true, conversation: conv({ id: 41, kind: "store", title: "QA-LT Tienda", subject: null, store: { id: 772, name: "QA-LT Tienda" } }), messages: [], has_more: false };
    }
    throw new Error(`inesperado ${path}`);
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Nueva charla"));
  fireEvent.click(screen.getByText("Con una tienda"));
  expect(await screen.findByText("QA-LT Tienda")).toBeInTheDocument();
  expect(screen.getByText("#772 · 2 sellers")).toBeInTheDocument();
  expect(screen.getByText("#9 · sin sellers · ya hay charla")).toBeInTheDocument();
  expect(screen.getByLabelText("Buscar tienda")).toHaveAttribute("placeholder", "Buscar por nombre o número de tienda");
  fireEvent.click(screen.getByText("QA-LT Tienda"));
  expect(await screen.findByText("Todavía no hay mensajes.")).toBeInTheDocument();
  expect(llamadas("POST", "/v2/chat/stores/772/conversation")).toHaveLength(1);
});

test("bandeja del equipo: el filtro Tiendas deja solo los chats de tiendas", async () => {
  const tienda = conv({ id: 21, kind: "store", title: "Kiosco Sol", subject: null, store: { id: 9, name: "Kiosco Sol" },
    last_message: { id: 8, body: "¿Retiran hoy?", author_name: "Ana Seller", created_at: "2026-11-06T12:00:00Z" }, unread: 1 });
  respond(() => inbox({ conversations: [conv(), tienda] }));
  render(<MensajesPage />);
  expect(await screen.findByText("Kiosco Sol")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Tiendas"));
  expect(screen.queryByText("Juan Pérez")).not.toBeInTheDocument();
  expect(screen.getByText("Kiosco Sol")).toBeInTheDocument();
});

test("panel del seller: sus tiendas, sin «Nueva charla» ni filtros; puede escribir", async () => {
  const tienda = (id: number, title: string) => conv({ id, kind: "store", role: "member", title, subject: null, store: { id, name: title }, last_message: null, unread: 0 });
  respond((path, opts) => {
    if (path === "/v2/chat/inbox") return inbox({ conversations: [tienda(31, "Tienda Uno"), tienda(32, "Tienda Dos")], is_team: false, unread_total: 0 });
    if (path === "/v2/chat/conversations/31/messages") return { ok: true, conversation: tienda(31, "Tienda Uno"), messages: [], has_more: false };
    throw new Error(`inesperado ${path}`);
  });
  render(<MensajesPage area="seller" />);
  expect(await screen.findByText("Tienda Dos")).toBeInTheDocument();
  expect(screen.getByText(/uno por cada tienda tuya/)).toBeInTheDocument();
  expect(screen.queryByText("Nueva charla")).not.toBeInTheDocument();
  expect(screen.queryByText("Personas")).not.toBeInTheDocument();
  fireEvent.click(screen.getByText("Tienda Uno"));
  expect(await screen.findByText("Todavía no hay mensajes.")).toBeInTheDocument();
  expect(screen.getByLabelText(/Escribí un mensaje|Mensaje/)).toBeInTheDocument();
});

test("panel del seller sin tiendas: lo explica", async () => {
  respond(() => inbox({ conversations: [], is_team: false, unread_total: 0 }));
  render(<MensajesPage area="seller" />);
  expect(await screen.findByText("No tenés tiendas asignadas. Si te falta alguna, pedíselo a Lynx.")).toBeInTheDocument();
});

test("bandeja del equipo: Mis chats, Todos y Sin respuesta; cada fila dice a quién está asignada", async () => {
  respond(() => inbox({
    conversations: [
      conv({ id: 11, title: "Juan Pérez", mine: true, assigned_to: [{ id: 7, name: "Ana" }], awaiting_reply: false }),
      conv({ id: 12, title: "Pedro Gómez", mine: false, assigned_to: [{ id: 8, name: "Beto" }], awaiting_reply: true }),
      conv({ id: 13, kind: "store", title: "Tienda Uno", subject: null, store: { id: 4, name: "Tienda Uno" }, mine: true, assigned_to: [], awaiting_reply: true }),
    ],
  }));
  render(<MensajesPage />);
  expect(await screen.findByText("Juan Pérez")).toBeInTheDocument();
  const ids = () => ["Juan Pérez", "Pedro Gómez", "Tienda Uno"].filter((t) => screen.queryByText(t));
  expect(ids()).toEqual(["Juan Pérez", "Tienda Uno"]);
  expect(screen.getByText("Chofer · Asignada a Ana")).toBeInTheDocument();
  expect(screen.getByText("Tienda · Sin asignar")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Todos"));
  expect(ids()).toEqual(["Juan Pérez", "Pedro Gómez", "Tienda Uno"]);
  expect(screen.getByText("Chofer · Asignada a Beto")).toBeInTheDocument();
  fireEvent.click(screen.getByText("Sin respuesta"));
  expect(ids()).toEqual(["Pedro Gómez", "Tienda Uno"]);
});

test("fuera del equipo no hay filtros de asignación", async () => {
  respond(() => inbox({ is_team: false, conversations: [conv({ kind: "direct", role: "member", title: "Ana", subject: null, mine: true })] }));
  render(<MensajesPage />);
  expect(await screen.findByText("Ana")).toBeInTheDocument();
  expect(screen.queryByText("Mis chats")).not.toBeInTheDocument();
});

test("?c= abre esa charla al entrar (el asistente deriva así)", async () => {
  mockSearch = "c=11";
  respond((path) => {
    if (path === "/v2/chat/inbox") return inbox();
    if (path.startsWith("/v2/chat/conversations/11/messages")) {
      return { ok: true, conversation: { id: 11, kind: "direct", title: "Nico", can_write: true }, messages: [msg(3, { body: "Pregunta al asistente: ¿y esto?" })], has_more: false };
    }
    return { ok: true };
  });
  render(<MensajesPage />);
  expect(await screen.findByText("Pregunta al asistente: ¿y esto?")).toBeInTheDocument();
});

// ===== Hito 2.2: respuestas citadas =====

test("responder: elegir muestra autor y fragmento arriba del campo sin tocar lo ya escrito; cancelar la quita", async () => {
  respond((path, opts) => {
    if (path === "/v2/chat/inbox") return inbox();
    if (path === "/v2/chat/conversations/11/messages" && (opts.method ?? "GET") === "GET") {
      return { ok: true, conversation: conv(), messages: [msg(2, { body: "¿Vamos hoy?" })], has_more: false };
    }
    if (path === "/v2/chat/conversations/11/read") return { ok: true };
    throw new Error(`inesperado ${path}`);
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Juan Pérez"));
  await screen.findByText("¿Vamos hoy?");

  fireEvent.change(screen.getByLabelText("Mensaje"), { target: { value: "ya estaba escribiendo" } });
  fireEvent.click(screen.getByLabelText("Responder a Juan Pérez"));
  expect(screen.getAllByText("¿Vamos hoy?")).toHaveLength(2); // la burbuja y la cita elegida
  expect(screen.getByLabelText("Cancelar respuesta")).toBeInTheDocument();
  expect((screen.getByLabelText("Mensaje") as HTMLTextAreaElement).value).toBe("ya estaba escribiendo");

  fireEvent.click(screen.getByLabelText("Cancelar respuesta"));
  expect(screen.queryByLabelText("Cancelar respuesta")).not.toBeInTheDocument();
  expect(screen.getAllByText("¿Vamos hoy?")).toHaveLength(1); // solo queda la burbuja
  expect((screen.getByLabelText("Mensaje") as HTMLTextAreaElement).value).toBe("ya estaba escribiendo");
});

test("responder un mensaje propio: la cita muestra «Vos», no se confunde con el otro autor", async () => {
  respond((path) => {
    if (path === "/v2/chat/inbox") return inbox();
    if (path.startsWith("/v2/chat/conversations/11/messages")) {
      return { ok: true, conversation: conv(), messages: [msg(2, { mine: true, author: null, body: "mensaje propio" })], has_more: false };
    }
    return { ok: true };
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Juan Pérez"));
  await screen.findByText("mensaje propio");
  fireEvent.click(screen.getByLabelText("Responder a Vos"));
  expect(screen.getByLabelText("Cancelar respuesta")).toBeInTheDocument();
  expect(screen.getAllByText("mensaje propio")).toHaveLength(2);
});

test("enviar manda reply_to_message_id solo cuando hay una cita elegida", async () => {
  let ultimoBody: any = null;
  let n = 0;
  respond((path, opts) => {
    if (path === "/v2/chat/inbox") return inbox();
    if (path === "/v2/chat/conversations/11/messages" && (opts.method ?? "GET") === "GET") {
      return { ok: true, conversation: conv(), messages: [msg(2, { body: "¿Vamos hoy?" })], has_more: false };
    }
    if (path === "/v2/chat/conversations/11/read") return { ok: true };
    if (path === "/v2/chat/conversations/11/messages" && opts.method === "POST") {
      ultimoBody = JSON.parse(opts.body);
      n += 1;
      return { ok: true, message: { id: 200 + n, kind: "text", body: ultimoBody.body, created_at: "2026-11-06T12:05:00Z", mine: true, from_team: true, reply_to: null } };
    }
    throw new Error(`inesperado ${path}`);
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Juan Pérez"));
  await screen.findByText("¿Vamos hoy?");

  fireEvent.change(screen.getByLabelText("Mensaje"), { target: { value: "sin cita" } });
  fireEvent.keyDown(screen.getByLabelText("Mensaje"), { key: "Enter" });
  await waitFor(() => expect(ultimoBody?.body).toBe("sin cita"));
  expect(ultimoBody).toEqual({ body: "sin cita" }); // sin reply_to_message_id: la clave ni viaja

  fireEvent.click(screen.getByLabelText("Responder a Juan Pérez"));
  fireEvent.change(screen.getByLabelText("Mensaje"), { target: { value: "con cita" } });
  fireEvent.keyDown(screen.getByLabelText("Mensaje"), { key: "Enter" });
  await waitFor(() => expect(ultimoBody?.body).toBe("con cita"));
  expect(ultimoBody).toEqual({ body: "con cita", reply_to_message_id: 2 });
});

test("envío fallido: conserva el texto y la cita elegida; BAD_REPLY da un mensaje comprensible y se puede cancelar", async () => {
  respond((path, opts) => {
    if (path === "/v2/chat/inbox") return inbox();
    if (path === "/v2/chat/conversations/11/messages" && (opts.method ?? "GET") === "GET") {
      return { ok: true, conversation: conv(), messages: [msg(2, { body: "¿Vamos hoy?" })], has_more: false };
    }
    if (path === "/v2/chat/conversations/11/read") return { ok: true };
    if (path === "/v2/chat/conversations/11/messages" && opts.method === "POST") {
      return { ok: false, error: "no se puede responder a ese mensaje", code: "BAD_REPLY", __status: 400 };
    }
    throw new Error(`inesperado ${path}`);
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Juan Pérez"));
  await screen.findByText("¿Vamos hoy?");
  fireEvent.click(screen.getByLabelText("Responder a Juan Pérez"));
  fireEvent.change(screen.getByLabelText("Mensaje"), { target: { value: "mi respuesta" } });
  fireEvent.keyDown(screen.getByLabelText("Mensaje"), { key: "Enter" });

  expect(await screen.findByText(/Ya no se puede responder a ese mensaje/)).toBeInTheDocument();
  expect((screen.getByLabelText("Mensaje") as HTMLTextAreaElement).value).toBe("mi respuesta");
  expect(screen.getByLabelText("Cancelar respuesta")).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Cancelar respuesta"));
  expect(screen.queryByLabelText("Cancelar respuesta")).not.toBeInTheDocument();
  expect((screen.getByLabelText("Mensaje") as HTMLTextAreaElement).value).toBe("mi respuesta");
});

test("cambiar de charla no traslada la cita elegida a la nueva", async () => {
  const otra = conv({ id: 12, title: "Avisos", subject: null });
  respond((path) => {
    if (path === "/v2/chat/inbox") return inbox({ conversations: [conv(), otra] });
    if (path.startsWith("/v2/chat/conversations/11/messages")) return { ok: true, conversation: conv(), messages: [msg(2, { body: "¿Vamos hoy?" })], has_more: false };
    if (path.startsWith("/v2/chat/conversations/12/messages")) return { ok: true, conversation: otra, messages: [msg(20, { body: "otro mensaje" })], has_more: false };
    return { ok: true };
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Juan Pérez"));
  await screen.findByText("¿Vamos hoy?");
  fireEvent.click(screen.getByLabelText("Responder a Juan Pérez"));
  expect(screen.getByLabelText("Cancelar respuesta")).toBeInTheDocument();

  fireEvent.click(screen.getByText("Avisos"));
  await screen.findByText("otro mensaje");
  expect(screen.queryByLabelText("Cancelar respuesta")).not.toBeInTheDocument();
});

test("una cita disponible muestra autor y fragmento; una no disponible muestra «Mensaje no disponible» sin exponer nada", async () => {
  respond((path) => {
    if (path === "/v2/chat/inbox") return inbox();
    if (path.startsWith("/v2/chat/conversations/11/messages")) {
      return {
        ok: true, conversation: conv(), has_more: false,
        messages: [
          msg(2, { body: "original" }),
          msg(3, { body: "respondiendo", reply_to: { id: 2, available: true, author_id: 50, author_name: "Juan Pérez", kind: "text", body: "original" } }),
          msg(4, { body: "otra respuesta", reply_to: { id: 99, available: false } }),
        ],
      };
    }
    return { ok: true };
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Juan Pérez"));
  await screen.findByText("respondiendo");
  expect(screen.getAllByText("original")).toHaveLength(2); // burbuja del m2 + cita del m3
  expect(screen.getByText("Mensaje no disponible")).toBeInTheDocument();
});

test("el polling actualiza la disponibilidad de una cita ya cargada, sin quedarse con una copia vieja", async () => {
  let ultimo = 3;
  let pedidos = 0;
  respond((path) => {
    if (path === "/v2/chat/inbox") return inbox({ conversations: [conv({ last_message: { id: ultimo, body: "x", author_name: "Juan Pérez", created_at: "2026-11-06T12:00:00Z" } })] });
    if (path === "/v2/chat/conversations/11/messages") {
      pedidos += 1;
      const disponible = pedidos === 1;
      const out = {
        ok: true, conversation: conv(), has_more: false,
        messages: [
          msg(2, { body: "original" }),
          msg(3, { body: "respondiendo", reply_to: disponible ? { id: 2, available: true, author_id: 50, author_name: "Juan Pérez", kind: "text", body: "original" } : { id: 2, available: false } }),
        ],
      };
      ultimo = 4;
      return out;
    }
    if (path === "/v2/chat/conversations/11/read") return { ok: true };
    throw new Error(`inesperado ${path}`);
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Juan Pérez"));
  await screen.findByText("respondiendo");
  expect(screen.getAllByText("original")).toHaveLength(2);

  // Mismo mecanismo que ya prueba "si la bandeja trae un mensaje más nuevo":
  // marcar leído recarga la bandeja, que ahora informa un mensaje más nuevo
  // y la charla se vuelve a pedir — esta vez con la cita ya sin disponibilidad.
  await waitFor(() => expect(pedidos).toBe(2));
  await waitFor(() => expect(screen.getAllByText("original")).toHaveLength(1));
  expect(screen.getByText("Mensaje no disponible")).toBeInTheDocument();
});

test("clic en una cita navega al mensaje original cuando está cargado", async () => {
  respond((path) => {
    if (path === "/v2/chat/inbox") return inbox();
    if (path.startsWith("/v2/chat/conversations/11/messages")) {
      return {
        ok: true, conversation: conv(), has_more: false,
        messages: [
          msg(2, { body: "original" }),
          msg(3, { body: "respondiendo", reply_to: { id: 2, available: true, author_id: 50, author_name: "Juan Pérez", kind: "text", body: "original" } }),
        ],
      };
    }
    return { ok: true };
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Juan Pérez"));
  await screen.findByText("respondiendo");
  fireEvent.click(screen.getByRole("button", { name: /Ir al mensaje citado/ }));
  expect((Element.prototype as any).scrollIntoView).toHaveBeenCalled();
});

test("compatibilidad: un mensaje anterior sin reply_to sigue funcionando igual, sin ninguna cita", async () => {
  respond((path) => {
    if (path === "/v2/chat/inbox") return inbox();
    if (path.startsWith("/v2/chat/conversations/11/messages")) {
      return { ok: true, conversation: conv(), messages: [msg(2, { body: "mensaje viejo, sin reply_to" })], has_more: false };
    }
    return { ok: true };
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Juan Pérez"));
  await screen.findByText("mensaje viejo, sin reply_to");
  expect(screen.queryByText("Mensaje no disponible")).not.toBeInTheDocument();
});

test("tienda, de a uno y handoff: también se puede elegir «Responder»", async () => {
  const tienda = conv({ id: 21, kind: "store", title: "Tienda Uno", subject: null, store: { id: 9, name: "Tienda Uno" } });
  const directa = conv({ id: 22, kind: "direct", role: "member", title: "Ana", subject: null, other: { id: 7, name: "Ana", online: false } });
  respond((path) => {
    if (path === "/v2/chat/inbox") return inbox({ conversations: [conv(), tienda, directa] });
    if (path.startsWith("/v2/chat/conversations/21/messages")) return { ok: true, conversation: tienda, messages: [msg(30, { body: "tienda msg" })], has_more: false };
    if (path.startsWith("/v2/chat/conversations/22/messages")) return { ok: true, conversation: directa, messages: [msg(31, { body: "directo msg", author: { id: 7, name: "Ana" } })], has_more: false };
    if (path.startsWith("/v2/chat/conversations/11/messages")) return { ok: true, conversation: conv(), messages: [msg(2, { kind: "handoff", body: "Pregunta al asistente: ¿y esto?" })], has_more: false };
    return { ok: true };
  });
  render(<MensajesPage />);

  fireEvent.click(await screen.findByText("Tienda Uno"));
  await screen.findByText("tienda msg");
  expect(screen.getByLabelText("Responder a Juan Pérez")).toBeInTheDocument();

  fireEvent.click(screen.getByText("Ana"));
  await screen.findByText("directo msg");
  expect(screen.getByLabelText("Responder a Ana")).toBeInTheDocument();

  fireEvent.click(screen.getByText("Juan Pérez"));
  await screen.findByText(/Pregunta al asistente/);
  expect(screen.getByLabelText("Responder a Juan Pérez")).toBeInTheDocument();
});

test("sin permiso de escritura: no se puede elegir «Responder» en ningún mensaje", async () => {
  const news = conv({ id: 12, title: "Avisos", subject: null, can_write: false });
  respond((path) => {
    if (path === "/v2/chat/inbox") return inbox({ conversations: [news] });
    if (path.startsWith("/v2/chat/conversations/12/messages")) return { ok: true, conversation: news, messages: [msg(60)], has_more: false };
    if (path === "/v2/chat/conversations/12/read") return { ok: true };
    return { ok: true };
  });
  render(<MensajesPage />);
  fireEvent.click(await screen.findByText("Avisos"));
  await screen.findByText("m60");
  expect(screen.queryByLabelText(/^Responder a/)).not.toBeInTheDocument();
});
