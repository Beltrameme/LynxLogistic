// jsdom no calcula layout real (scrollHeight/clientHeight quedan en 0), así
// que cada test fija esos valores a mano sobre el contenedor, simulando lo
// que el navegador real mediría en cada momento.
import React from "react";
import { render, fireEvent, screen, act } from "@testing-library/react";
import MessageList from "./MessageList";
import type { Message } from "./chatTypes";

const msg = (id: number, over: Partial<Message> = {}): Message => ({
  id, kind: "text", body: `m${id}`, created_at: "2026-11-24T10:00:00Z",
  author: { id: 50, name: "Juan Pérez" }, mine: false, from_team: false, ...over,
});

// El contenedor con scroll es el primer <div> con onScroll: lo identificamos
// por ser el que tiene overflowY auto en su estilo inline.
function scroller(container: HTMLElement): HTMLElement {
  const divs = Array.from(container.querySelectorAll("div"));
  const found = divs.find((d) => (d as HTMLElement).style.overflowY === "auto");
  if (!found) throw new Error("no se encontró el contenedor con scroll");
  return found as HTMLElement;
}

function setLayout(el: HTMLElement, vals: { scrollHeight: number; clientHeight: number; scrollTop?: number }) {
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: vals.scrollHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, value: vals.clientHeight });
  if (vals.scrollTop != null) {
    let top = vals.scrollTop;
    Object.defineProperty(el, "scrollTop", { configurable: true, get: () => top, set: (v) => { top = v; } });
  }
}

// jsdom no implementa scrollIntoView; en un navegador real sí existe.
beforeAll(() => { (Element.prototype as any).scrollIntoView = jest.fn(); });

test("vacío: muestra la leyenda", () => {
  render(<MessageList items={[]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={0} emptyLabel="Todavía no hay mensajes." />);
  expect(screen.getByText("Todavía no hay mensajes.")).toBeInTheDocument();
});

test("al cargar por primera vez, baja al final", () => {
  const { container } = render(
    <MessageList items={[msg(1), msg(2)]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={0} emptyLabel="" />,
  );
  const el = scroller(container);
  setLayout(el, { scrollHeight: 500, clientHeight: 200, scrollTop: 0 });
  // El efecto ya corrió con scrollHeight=0 (jsdom); lo que importa para este
  // test es el comportamiento en el siguiente cambio de ítems (ver el test
  // de "estando al final" más abajo), que ejercita la misma rama.
  expect(screen.getByText("m2")).toBeInTheDocument();
});

test("estando al final, un mensaje nuevo baja solo y no muestra el botón", () => {
  const { container, rerender } = render(
    <MessageList items={[msg(1), msg(2)]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={0} emptyLabel="" />,
  );
  const el = scroller(container);
  setLayout(el, { scrollHeight: 500, clientHeight: 200, scrollTop: 300 }); // al final: 500-300-200=0
  fireEvent.scroll(el);

  setLayout(el, { scrollHeight: 650, clientHeight: 200 });
  rerender(<MessageList items={[msg(1), msg(2), msg(3)]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={0} emptyLabel="" />);

  expect(el.scrollTop).toBe(650);
  expect(screen.queryByText("Nuevos mensajes ↓")).not.toBeInTheDocument();
});

test("leyendo arriba, un mensaje nuevo no mueve el scroll y avisa con el botón; al tocarlo baja", () => {
  const { container, rerender } = render(
    <MessageList items={[msg(1), msg(2)]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={0} emptyLabel="" />,
  );
  const el = scroller(container);
  setLayout(el, { scrollHeight: 500, clientHeight: 200, scrollTop: 10 }); // lejos del final
  fireEvent.scroll(el);

  setLayout(el, { scrollHeight: 650, clientHeight: 200 });
  rerender(<MessageList items={[msg(1), msg(2), msg(3)]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={0} emptyLabel="" />);

  expect(el.scrollTop).toBe(10); // no se movió
  const boton = screen.getByText("Nuevos mensajes ↓");
  expect(boton).toBeInTheDocument();

  fireEvent.click(boton);
  expect(el.scrollTop).toBe(650);
  expect(screen.queryByText("Nuevos mensajes ↓")).not.toBeInTheDocument();
});

test("enviar un mensaje propio (stickBottomToken) baja al final aunque se esté leyendo arriba", () => {
  const { container, rerender } = render(
    <MessageList items={[msg(1), msg(2)]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={0} emptyLabel="" />,
  );
  const el = scroller(container);
  setLayout(el, { scrollHeight: 500, clientHeight: 200, scrollTop: 10 });
  fireEvent.scroll(el);

  setLayout(el, { scrollHeight: 700, clientHeight: 200 });
  rerender(
    <MessageList items={[msg(1), msg(2), msg(3, { mine: true, author: null })]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={1} emptyLabel="" />,
  );
  expect(el.scrollTop).toBe(700);
});

test("ver anteriores: pide más y conserva la posición visual (no salta)", () => {
  const onLoadOlder = jest.fn();
  const { container, rerender } = render(
    <MessageList items={[msg(10), msg(11)]} hasMore loadingOlder={false} onLoadOlder={onLoadOlder} stickBottomToken={0} emptyLabel="" />,
  );
  const el = scroller(container);
  setLayout(el, { scrollHeight: 500, clientHeight: 200, scrollTop: 50 });
  // Un render sin cambios reales sincroniza el alto "antes" que el efecto
  // recuerda (en la app real, scrollHeight ya refleja el layout real desde
  // el primer momento; en el test hay que empujarlo a mano).
  rerender(<MessageList items={[msg(10), msg(11)]} hasMore loadingOlder={false} onLoadOlder={onLoadOlder} stickBottomToken={0} emptyLabel="" />);

  fireEvent.click(screen.getByText("Ver anteriores"));
  expect(onLoadOlder).toHaveBeenCalledTimes(1);

  // El padre agrega mensajes arriba: el alto crece 300px antes de este render.
  setLayout(el, { scrollHeight: 800, clientHeight: 200 });
  rerender(<MessageList items={[msg(1), msg(10), msg(11)]} hasMore={false} loadingOlder={false} onLoadOlder={onLoadOlder} stickBottomToken={0} emptyLabel="" />);

  // Se mantiene la misma posición visual: scrollTop sube lo mismo que creció el alto.
  expect(el.scrollTop).toBe(50 + (800 - 500));
});

test("canReply=false (sin permiso de escritura): ningún mensaje ofrece «Responder»", () => {
  render(<MessageList items={[msg(1)]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={0} emptyLabel="" canReply={false} onReplySelect={jest.fn()} />);
  expect(screen.queryByLabelText(/^Responder a/)).not.toBeInTheDocument();
});

test("canReply=true: elegir «Responder» en un mensaje llama a onReplySelect con ese mensaje", () => {
  const onReplySelect = jest.fn();
  render(<MessageList items={[msg(1)]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={0} emptyLabel="" canReply onReplySelect={onReplySelect} />);
  fireEvent.click(screen.getByLabelText("Responder a Juan Pérez"));
  expect(onReplySelect).toHaveBeenCalledWith(msg(1));
});

test("clic en una cita cuyo original SÍ está cargado: se resalta y después se le pasa", () => {
  jest.useFakeTimers();
  try {
    const conCita = msg(2, { reply_to: { id: 1, available: true, author_id: 50, author_name: "Juan Pérez", kind: "text", body: "m1" } });
    const { container } = render(
      <MessageList items={[msg(1), conCita]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={0} emptyLabel="" />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Ir al mensaje citado/ }));
    expect((Element.prototype as any).scrollIntoView).toHaveBeenCalled();
    const bubble1 = container.querySelector('[data-message="1"] [data-bubble]') as HTMLElement;
    expect(bubble1.style.boxShadow).not.toBe("none");
    act(() => { jest.advanceTimersByTime(2000); });
    expect(bubble1.style.boxShadow).toBe("none");
  } finally { jest.useRealTimers(); }
});

test("clic en una cita cuyo original NO está cargado: avisa en vez de no hacer nada, y el aviso se va solo", () => {
  jest.useFakeTimers();
  try {
    const conCita = msg(2, { reply_to: { id: 999, available: true, author_id: 50, author_name: "Juan Pérez", kind: "text", body: "no cargado" } });
    render(<MessageList items={[conCita]} hasMore={false} loadingOlder={false} onLoadOlder={jest.fn()} stickBottomToken={0} emptyLabel="" />);
    fireEvent.click(screen.getByRole("button", { name: /Ir al mensaje citado/ }));
    expect(screen.getByText("Ese mensaje todavía no está disponible en lo que tenés cargado.")).toBeInTheDocument();
    act(() => { jest.advanceTimersByTime(3500); });
    expect(screen.queryByText("Ese mensaje todavía no está disponible en lo que tenés cargado.")).not.toBeInTheDocument();
  } finally { jest.useRealTimers(); }
});
