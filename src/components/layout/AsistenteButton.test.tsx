// Botón ✦ del panel: el asistente de los usuarios internos. Pregunta, muestra
// la respuesta y, cuando deriva, abre la charla con el Administrador Total.
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import AsistenteButton from "./AsistenteButton";
import { useAuth } from "../../context/AuthContext";
import { authFetch } from "../../lib/authFetch";

jest.mock("../../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../../lib/authFetch", () => ({ authFetch: jest.fn() }));
// Como en el resto del repo: react-router-dom 7 no carga en jest.
const mockNavigate = jest.fn();
jest.mock("react-router-dom", () => ({ useNavigate: () => mockNavigate }), { virtual: true });
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

function respond(handler: (path: string, opts: any) => any) {
  mockAuthFetch.mockImplementation(async (path: string, opts: any = {}) => {
    const body = handler(path, opts);
    const status = body?.__status ?? 200;
    return { ok: status < 400, status, json: async () => body } as any;
  });
}

const montar = () => render(<AsistenteButton />);

beforeEach(() => {
  (useAuth as jest.Mock).mockReturnValue({ token: "tok" });
  mockAuthFetch.mockReset();
  mockNavigate.mockReset();
});

test("pregunta, responde y, si deriva, abre la charla con el Administrador Total elegido", async () => {
  const NICO = { id: 5, name: "Nico", online: true };
  respond((path, opts) => {
    if (path === "/v2/assistant/status") return { ok: true, enabled: true, daily_limit: 60, remaining_today: 60, derivar_a: [NICO] };
    if (path === "/v2/assistant/conversations/latest") return { ok: true, conversation: null };
    if (path === "/v2/assistant/messages") {
      const { message } = JSON.parse(opts.body);
      return message.includes("liquidación")
        ? { ok: true, conversation_id: 3, message: { id: 21, role: "assistant", content: "Eso no lo tengo.", escalated: true }, derivar_a: [NICO], remaining_today: 58 }
        : { ok: true, conversation_id: 3, message: { id: 20, role: "assistant", content: "Andá a «Colectas» › «En vivo».", escalated: false }, remaining_today: 59 };
    }
    if (path === "/v2/chat/handoff/interno") return { ok: true, conversation_id: 77 };
    return { __status: 404, ok: false };
  });
  montar();
  fireEvent.click(screen.getByRole("button", { name: "Asistente" }));
  expect(await screen.findByText(/Te quedan 60 preguntas hoy/)).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Tu pregunta"), { target: { value: "¿dónde veo las colectas?" } });
  fireEvent.click(screen.getByRole("button", { name: "Preguntar" }));
  expect(await screen.findByText("Andá a «Colectas» › «En vivo».")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Nico/ })).not.toBeInTheDocument();
  // Aunque no derive, se puede consultar igual.
  expect(screen.getByRole("button", { name: /¿No te sirvió\?/ })).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Tu pregunta"), { target: { value: "¿cómo anulo una liquidación?" } });
  fireEvent.keyDown(screen.getByLabelText("Tu pregunta"), { key: "Enter" });
  expect(await screen.findByText("Eso no lo tengo.")).toBeInTheDocument();
  // La segunda pregunta sigue el mismo hilo.
  const segunda = mockAuthFetch.mock.calls.filter(([p]: any) => p === "/v2/assistant/messages")[1] as any;
  expect(JSON.parse(segunda[1].body)).toEqual({ message: "¿cómo anulo una liquidación?", conversation_id: 3 });
  expect(screen.getByText(/Te quedan 58 preguntas hoy/)).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /Nico/ }));
  await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/admin/mensajes?c=77"));
  const pase = mockAuthFetch.mock.calls.find(([p]: any) => p === "/v2/chat/handoff/interno") as any;
  expect(JSON.parse(pase[1].body)).toEqual({ assistant_message_id: 21, user_id: 5 });
  expect(screen.queryByRole("dialog", { name: "Asistente de Lynx" })).not.toBeInTheDocument();
});

test("retoma la última charla y, si el servidor no tiene el asistente, lo dice", async () => {
  respond((path) => {
    if (path === "/v2/assistant/status") return { ok: true, enabled: false, daily_limit: 60, remaining_today: 60, derivar_a: [] };
    if (path === "/v2/assistant/conversations/latest") {
      return { ok: true, conversation: { id: 9, messages: [{ id: 1, role: "user", content: "hola" }, { id: 2, role: "assistant", content: "¿En qué te ayudo?" }] } };
    }
    return { __status: 404, ok: false };
  });
  montar();
  fireEvent.click(screen.getByRole("button", { name: "Asistente" }));
  expect(await screen.findByText("¿En qué te ayudo?")).toBeInTheDocument();
  expect(screen.getByText(/todavía no está configurado/)).toBeInTheDocument();
  expect(screen.getByLabelText("Tu pregunta")).toBeDisabled();
});

test("si falla la pregunta, vuelve al cuadro para reintentar", async () => {
  respond((path) => {
    if (path === "/v2/assistant/status") return { ok: true, enabled: true, daily_limit: 60, remaining_today: 1 };
    if (path === "/v2/assistant/conversations/latest") return { ok: true, conversation: null };
    if (path === "/v2/assistant/messages") return { __status: 503, ok: false, error: "el modelo está ocupado" };
    return { __status: 404, ok: false };
  });
  montar();
  fireEvent.click(screen.getByRole("button", { name: "Asistente" }));
  await screen.findByText(/Te quedan 1 preguntas hoy/);
  fireEvent.change(screen.getByLabelText("Tu pregunta"), { target: { value: "¿y esto?" } });
  fireEvent.click(screen.getByRole("button", { name: "Preguntar" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("el modelo está ocupado");
  expect(screen.getByLabelText("Tu pregunta")).toHaveValue("¿y esto?");
  expect(screen.queryByText("¿y esto?", { selector: "[data-role=user]" })).not.toBeInTheDocument();
});

test("¿No te sirvió?: ofrece a los Administradores Totales aunque el asistente no haya derivado", async () => {
  respond((path, opts) => {
    if (path === "/v2/assistant/status") return { ok: true, enabled: true, daily_limit: 60, remaining_today: 60, derivar_a: [{ id: 7, name: "Lautaro" }] };
    if (path === "/v2/assistant/conversations/latest") {
      return { ok: true, conversation: { id: 9, messages: [{ id: 1, role: "user", content: "¿y esto?" }, { id: 2, role: "assistant", content: "Mirá en Liquidaciones." }] } };
    }
    if (path === "/v2/chat/handoff/interno") return { ok: true, conversation_id: 12 };
    return { __status: 404, ok: false };
  });
  montar();
  fireEvent.click(screen.getByRole("button", { name: "Asistente" }));
  fireEvent.click(await screen.findByRole("button", { name: /¿No te sirvió\?/ }));
  fireEvent.click(screen.getByRole("button", { name: /Lautaro/ }));
  await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith("/admin/mensajes?c=12"));
  const pase = mockAuthFetch.mock.calls.find(([p]: any) => p === "/v2/chat/handoff/interno") as any;
  expect(JSON.parse(pase[1].body)).toEqual({ assistant_message_id: 2, user_id: 7 });
});
