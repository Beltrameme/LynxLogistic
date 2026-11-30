// Botón 💬: elegir tipo, escribir, adjuntar captura, enviar con la pantalla
// actual, error del servidor y cierre.
import React from "react";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import FeedbackButton from "./FeedbackButton";
import { useAuth } from "../../context/AuthContext";
import { authFetch } from "../../lib/authFetch";
import { shrinkImage } from "../../lib/feedback";

jest.mock("../../context/AuthContext", () => ({ useAuth: jest.fn() }));
jest.mock("../../lib/authFetch", () => ({ authFetch: jest.fn() }));
// jsdom no tiene canvas: la reducción de la imagen se prueba en el navegador.
jest.mock("../../lib/feedback", () => ({
  ...jest.requireActual("../../lib/feedback"),
  shrinkImage: jest.fn(),
}));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;
const mockShrink = shrinkImage as jest.MockedFunction<typeof shrinkImage>;

function reply(status: number, body: any) {
  mockAuthFetch.mockResolvedValue({ ok: status < 400, status, json: async () => body } as any);
}

beforeEach(() => {
  (useAuth as jest.Mock).mockReturnValue({ token: "tok" });
  mockAuthFetch.mockReset();
  mockShrink.mockResolvedValue("data:image/jpeg;base64,AAAA");
  window.history.pushState({}, "", "/driver/deliveries?f=hoy");
});

const abrir = () => fireEvent.click(screen.getByRole("button", { name: "Sugerencias y errores" }));
const enviar = () => screen.getByRole("button", { name: "Enviar" });

test("hay que elegir el tipo y escribir algo para poder enviar", () => {
  render(<FeedbackButton />);
  abrir();
  expect(screen.getByRole("dialog", { name: "Sugerencias y errores" })).toBeInTheDocument();
  expect(enviar()).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Mensaje"), { target: { value: "El botón de escanear no responde" } });
  expect(enviar()).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: /Algo anda mal/ }));
  expect(enviar()).toBeEnabled();
});

test("envía tipo, mensaje, pantalla, ventana y captura, y agradece", async () => {
  reply(201, { ok: true, report: { id: 3 } });
  render(<FeedbackButton />);
  abrir();
  fireEvent.click(screen.getByRole("button", { name: /Tengo una sugerencia/ }));
  fireEvent.change(screen.getByLabelText("Mensaje"), { target: { value: "  Filtrar por zona  " } });
  const file = new File(["x"], "captura.png", { type: "image/png" });
  fireEvent.change(screen.getByLabelText("Adjuntar captura"), { target: { files: [file] } });
  expect(await screen.findByAltText("Captura adjunta")).toBeInTheDocument();

  fireEvent.click(enviar());
  expect(await screen.findByText(/Gracias! Lo recibimos/)).toBeInTheDocument();
  const [path, opts] = mockAuthFetch.mock.calls[0] as any;
  expect(path).toBe("/v2/feedback");
  expect(opts.method).toBe("POST");
  const body = JSON.parse(opts.body);
  expect(body).toEqual({
    kind: "SUGERENCIA",
    message: "Filtrar por zona",
    page: "/driver/deliveries?f=hoy",
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    screenshot: "data:image/jpeg;base64,AAAA",
  });

  fireEvent.click(screen.getAllByRole("button", { name: "Cerrar" })[1]);
  expect(screen.queryByRole("dialog")).toBeNull();
  // Al volver a abrir arranca vacío.
  abrir();
  expect((screen.getByLabelText("Mensaje") as HTMLTextAreaElement).value).toBe("");
});

test("un archivo que no es imagen no se adjunta", async () => {
  render(<FeedbackButton />);
  abrir();
  const file = new File(["x"], "notas.txt", { type: "text/plain" });
  fireEvent.change(screen.getByLabelText("Adjuntar captura"), { target: { files: [file] } });
  expect(await screen.findByRole("alert")).toHaveTextContent("tiene que ser una imagen");
  expect(screen.queryByAltText("Captura adjunta")).toBeNull();
});

test("si el servidor rechaza, muestra el motivo y deja el texto", async () => {
  reply(429, { ok: false, error: "Ya mandaste muchos reportes en la última hora." });
  render(<FeedbackButton />);
  abrir();
  fireEvent.click(screen.getByRole("button", { name: /Algo anda mal/ }));
  fireEvent.change(screen.getByLabelText("Mensaje"), { target: { value: "No anda" } });
  fireEvent.click(enviar());
  expect(await screen.findByRole("alert")).toHaveTextContent("muchos reportes");
  expect((screen.getByLabelText("Mensaje") as HTMLTextAreaElement).value).toBe("No anda");
  await waitFor(() => expect(enviar()).toBeEnabled());
});

test("Escape y Cancelar cierran sin enviar", () => {
  render(<FeedbackButton />);
  abrir();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  abrir();
  fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mockAuthFetch).not.toHaveBeenCalled();
});

// Auditoría (24-oct): seleccionar texto arrastrando desde el mensaje hasta
// afuera del cuadro hacía «click» en el velo: se cerraba y se perdía lo escrito.
test("arrastrar una selección desde el mensaje hasta el velo no cierra; un toque en el velo sí", () => {
  render(<FeedbackButton />);
  abrir();
  const mensaje = screen.getByLabelText("Mensaje");
  fireEvent.change(mensaje, { target: { value: "Texto largo que estoy seleccionando" } });
  const velo = screen.getByRole("dialog", { name: "Sugerencias y errores" }).parentElement as HTMLElement;
  fireEvent.mouseDown(mensaje);
  fireEvent.mouseUp(velo);
  fireEvent.click(velo);
  expect(screen.getByRole("dialog", { name: "Sugerencias y errores" })).toBeInTheDocument();
  expect(screen.getByLabelText("Mensaje")).toHaveValue("Texto largo que estoy seleccionando");

  fireEvent.mouseDown(velo);
  fireEvent.click(velo);
  expect(screen.queryByRole("dialog", { name: "Sugerencias y errores" })).toBeNull();
});

// Auditoría (24-oct): cerrar mientras la captura se preparaba la dejaba
// puesta para la próxima vez que se abría.
test("cerrar mientras se prepara la captura: al volver a abrir no aparece", async () => {
  let terminar: (v: string) => void = () => {};
  mockShrink.mockImplementationOnce(() => new Promise((r) => { terminar = r; }));
  render(<FeedbackButton />);
  abrir();
  fireEvent.change(screen.getByLabelText("Adjuntar captura"), { target: { files: [new File(["x"], "c.png", { type: "image/png" })] } });
  expect(screen.getByRole("button", { name: "Preparando…" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Cancelar" }));
  await act(async () => { terminar("data:image/jpeg;base64,VIEJA"); });
  abrir();
  expect(screen.queryByAltText("Captura adjunta")).toBeNull();
  expect(screen.getByRole("button", { name: "📎 Adjuntar captura" })).toBeEnabled();
});

test("el foco entra al abrir, Tab no sale del diálogo y al cerrar vuelve al botón", () => {
  render(<FeedbackButton />);
  const boton = screen.getByRole("button", { name: "Sugerencias y errores" });
  boton.focus();
  abrir();
  const dialogo = screen.getByRole("dialog", { name: "Sugerencias y errores" });
  expect(dialogo.contains(document.activeElement)).toBe(true);
  const cerrar = screen.getByRole("button", { name: "Cerrar" });
  expect(document.activeElement).toBe(cerrar);
  // Shift+Tab desde el primero va al último (Cancelar; Enviar está deshabilitado).
  fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancelar" }));
  fireEvent.keyDown(document, { key: "Tab" });
  expect(document.activeElement).toBe(cerrar);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(boton);
});
