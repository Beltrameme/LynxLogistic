import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import MessageBubble from "./MessageBubble";
import type { Message } from "./chatTypes";

const msg = (over: Partial<Message> = {}): Message => ({
  id: 1, kind: "text", body: "hola", created_at: "2026-11-24T10:00:00Z",
  author: { id: 50, name: "Juan Pérez" }, mine: false, from_team: false, ...over,
});

test("mensaje recibido con cabecera: muestra el autor y el cuerpo", () => {
  render(<MessageBubble message={msg()} showAuthor grouped={false} />);
  expect(screen.getByText("Juan Pérez")).toBeInTheDocument();
  expect(screen.getByText("hola")).toBeInTheDocument();
});

test("mensaje agrupado: no repite el nombre del autor", () => {
  render(<MessageBubble message={msg()} showAuthor={false} grouped />);
  expect(screen.queryByText("Juan Pérez")).not.toBeInTheDocument();
});

test("mensaje propio: nunca muestra «Vos» como cabecera aunque showAuthor viniera true", () => {
  render(<MessageBubble message={msg({ mine: true, author: null })} showAuthor grouped={false} />);
  // El nombre del que escribe nunca se etiqueta en los mensajes propios.
  expect(screen.queryByText("Vos")).not.toBeInTheDocument();
});

test("mensaje handoff: se diferencia con la etiqueta", () => {
  render(<MessageBubble message={msg({ kind: "handoff", body: "Pregunta al asistente: ¿y el Turbo?" })} showAuthor grouped={false} />);
  expect(screen.getByText("Derivado por el asistente")).toBeInTheDocument();
});

test("una URL del cuerpo se renderiza como enlace", () => {
  render(<MessageBubble message={msg({ body: "mirá https://wynflex.com.ar/envios/123" })} showAuthor grouped={false} />);
  const link = screen.getByRole("link", { name: "https://wynflex.com.ar/envios/123" });
  expect(link).toHaveAttribute("href", "https://wynflex.com.ar/envios/123");
  expect(link).toHaveAttribute("target", "_blank");
});

test("respeta los saltos de línea del cuerpo", () => {
  const { container } = render(<MessageBubble message={msg({ body: "línea uno\nlínea dos" })} showAuthor grouped={false} />);
  const bubble = container.querySelector("[data-message]") as HTMLElement;
  expect(bubble.textContent).toContain("línea uno");
  expect(bubble.textContent).toContain("línea dos");
  const burbuja = bubble.querySelector("[data-bubble]") as HTMLElement;
  expect(burbuja.style.whiteSpace).toBe("pre-wrap");
});

test("sin onReply: no ofrece «Responder» (charla de solo lectura)", () => {
  render(<MessageBubble message={msg()} showAuthor grouped={false} />);
  expect(screen.queryByLabelText(/^Responder a/)).not.toBeInTheDocument();
});

test("con onReply: el botón aparece tanto en mensajes propios como ajenos y manda el mensaje completo", () => {
  const onReply = jest.fn();
  const { rerender } = render(<MessageBubble message={msg()} showAuthor grouped={false} onReply={onReply} />);
  fireEvent.click(screen.getByLabelText("Responder a Juan Pérez"));
  expect(onReply).toHaveBeenCalledWith(msg());

  const propio = msg({ id: 2, mine: true, author: null });
  rerender(<MessageBubble message={propio} showAuthor grouped={false} onReply={onReply} />);
  fireEvent.click(screen.getByLabelText("Responder a Vos"));
  expect(onReply).toHaveBeenCalledWith(propio);
});

test("mensaje con cita disponible: muestra autor y fragmento citados, clickeable hacia el original", () => {
  const onJump = jest.fn();
  const conCita = msg({ reply_to: { id: 7, available: true, author_id: 50, author_name: "Juan Pérez", kind: "text", body: "¿vas a venir?" } });
  render(<MessageBubble message={conCita} showAuthor grouped={false} onJumpToReply={onJump} />);
  expect(screen.getByText("¿vas a venir?")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Ir al mensaje citado/ }));
  expect(onJump).toHaveBeenCalledWith(7);
});

test("mensaje con cita no disponible: «Mensaje no disponible», sin autor ni contenido, no clickeable", () => {
  const onJump = jest.fn();
  const citaCaida = msg({ reply_to: { id: 7, available: false } });
  render(<MessageBubble message={citaCaida} showAuthor grouped={false} onJumpToReply={onJump} />);
  expect(screen.getByText("Mensaje no disponible")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Ir al mensaje citado/ })).not.toBeInTheDocument();
});

test("mensaje sin reply_to (compatibilidad con mensajes anteriores): no muestra ninguna cita", () => {
  // msg() no trae reply_to (ni siquiera la clave): así venían todos los
  // mensajes antes de esta etapa.
  render(<MessageBubble message={msg()} showAuthor grouped={false} />);
  expect(screen.queryByText("Mensaje no disponible")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Ir al mensaje citado/ })).not.toBeInTheDocument();
});

test("resaltado temporal: cambia el estilo de la burbuja mientras highlighted es true", () => {
  const { container, rerender } = render(<MessageBubble message={msg()} showAuthor grouped={false} highlighted={false} />);
  const burbuja = () => container.querySelector("[data-bubble]") as HTMLElement;
  expect(burbuja().style.boxShadow).toBe("none");
  rerender(<MessageBubble message={msg()} showAuthor grouped={false} highlighted />);
  expect(burbuja().style.boxShadow).not.toBe("none");
});
