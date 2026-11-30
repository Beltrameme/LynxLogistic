import React, { useState } from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import MessageInput from "./MessageInput";

// Envoltorio controlado, como lo usaría MensajesPage (el borrador vive afuera).
function Wrapper({ onSend, initial = "", maxLength = 2000 }: { onSend: (v: string) => void; initial?: string; maxLength?: number }) {
  const [value, setValue] = useState(initial);
  return <MessageInput value={value} onChange={setValue} onSend={() => onSend(value)} busy={false} maxLength={maxLength} />;
}

test("Enter envía; Shift+Enter no", () => {
  const onSend = jest.fn();
  render(<Wrapper onSend={onSend} initial="hola" />);
  const ta = screen.getByLabelText("Mensaje");
  fireEvent.keyDown(ta, { key: "Enter", shiftKey: true });
  expect(onSend).not.toHaveBeenCalled();
  fireEvent.keyDown(ta, { key: "Enter" });
  expect(onSend).toHaveBeenCalledWith("hola");
});

test("el botón Enviar se deshabilita sin texto y durante el envío", () => {
  render(<MessageInput value="" onChange={jest.fn()} onSend={jest.fn()} busy={false} maxLength={2000} />);
  expect(screen.getByText("Enviar")).toBeDisabled();
  render(<MessageInput value="hola" onChange={jest.fn()} onSend={jest.fn()} busy maxLength={2000} />);
  expect(screen.getByText("Enviando…")).toBeDisabled();
});

test("respeta el límite de caracteres existente (atributo maxLength)", () => {
  render(<MessageInput value="" onChange={jest.fn()} onSend={jest.fn()} busy={false} maxLength={2000} />);
  expect(screen.getByLabelText("Mensaje")).toHaveAttribute("maxlength", "2000");
});

test("el selector de emojis inserta en la posición del cursor, no al final", () => {
  const onSend = jest.fn();
  const { getByLabelText, getByText } = render(<Wrapper onSend={onSend} initial="hola mundo" />);
  const ta = getByLabelText("Mensaje") as HTMLTextAreaElement;
  ta.setSelectionRange(4, 4); // justo después de "hola"
  fireEvent.click(getByLabelText("Emojis"));
  fireEvent.click(getByLabelText("Insertar 😀"));
  expect(ta.value).toBe("hola😀 mundo");
});

test("no inserta un emoji si se pasaría del límite", () => {
  function WrapperLimite() {
    const [value, setValue] = useState("ab");
    return <MessageInput value={value} onChange={setValue} onSend={jest.fn()} busy={false} maxLength={3} />;
  }
  const { getByLabelText } = render(<WrapperLimite />);
  const ta = getByLabelText("Mensaje") as HTMLTextAreaElement;
  ta.setSelectionRange(2, 2);
  fireEvent.click(getByLabelText("Emojis"));
  fireEvent.click(getByLabelText("Insertar 😀"));
  expect(ta.value).toBe("ab");
});

test("el botón de cerrar del selector lo cierra", () => {
  render(<MessageInput value="" onChange={jest.fn()} onSend={jest.fn()} busy={false} maxLength={2000} />);
  fireEvent.click(screen.getByLabelText("Emojis"));
  expect(screen.getByLabelText("Cerrar selector de emojis")).toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Cerrar selector de emojis"));
  expect(screen.queryByLabelText("Cerrar selector de emojis")).not.toBeInTheDocument();
});

test("sin replyingTo: no muestra ninguna cita arriba del campo", () => {
  render(<MessageInput value="" onChange={jest.fn()} onSend={jest.fn()} busy={false} maxLength={2000} />);
  expect(screen.queryByLabelText("Cancelar respuesta")).not.toBeInTheDocument();
});

test("con replyingTo: muestra autor y fragmento, y enfoca el campo automáticamente", () => {
  render(
    <MessageInput value="" onChange={jest.fn()} onSend={jest.fn()} busy={false} maxLength={2000}
      replyingTo={{ id: 5, authorName: "Juan Pérez", body: "¿Hoy hay colecta?" }} onCancelReply={jest.fn()} />,
  );
  expect(screen.getByText("Juan Pérez")).toBeInTheDocument();
  expect(screen.getByText("¿Hoy hay colecta?")).toBeInTheDocument();
  expect(screen.getByLabelText("Mensaje")).toHaveFocus();
});

test("conserva lo que ya se estaba escribiendo al elegir una cita (texto y cita viven separados)", () => {
  function Wrapper2() {
    const [value, setValue] = useState("ya estaba escribiendo esto");
    const [replyingTo, setReplyingTo] = useState<{ id: number; authorName: string; body: string } | null>(null);
    return (
      <>
        <button onClick={() => setReplyingTo({ id: 1, authorName: "Ana", body: "hola" })}>elegir cita</button>
        <MessageInput value={value} onChange={setValue} onSend={jest.fn()} busy={false} maxLength={2000} replyingTo={replyingTo} onCancelReply={() => setReplyingTo(null)} />
      </>
    );
  }
  render(<Wrapper2 />);
  fireEvent.click(screen.getByText("elegir cita"));
  expect((screen.getByLabelText("Mensaje") as HTMLTextAreaElement).value).toBe("ya estaba escribiendo esto");
});

test("cancelar con el botón: se va la cita y el texto escrito queda igual", () => {
  function Wrapper3() {
    const [value, setValue] = useState("texto");
    const [replyingTo, setReplyingTo] = useState<{ id: number; authorName: string; body: string } | null>({ id: 1, authorName: "Ana", body: "hola" });
    return <MessageInput value={value} onChange={setValue} onSend={jest.fn()} busy={false} maxLength={2000} replyingTo={replyingTo} onCancelReply={() => setReplyingTo(null)} />;
  }
  render(<Wrapper3 />);
  fireEvent.click(screen.getByLabelText("Cancelar respuesta"));
  expect(screen.queryByText("Ana")).not.toBeInTheDocument();
  expect((screen.getByLabelText("Mensaje") as HTMLTextAreaElement).value).toBe("texto");
});

test("cancelar con Escape: mismo efecto que el botón", () => {
  const onCancelReply = jest.fn();
  render(
    <MessageInput value="texto" onChange={jest.fn()} onSend={jest.fn()} busy={false} maxLength={2000}
      replyingTo={{ id: 1, authorName: "Ana", body: "hola" }} onCancelReply={onCancelReply} />,
  );
  fireEvent.keyDown(screen.getByLabelText("Mensaje"), { key: "Escape" });
  expect(onCancelReply).toHaveBeenCalledTimes(1);
});

test("Escape sin ninguna cita elegida: no hace nada (no explota sin onCancelReply)", () => {
  render(<MessageInput value="texto" onChange={jest.fn()} onSend={jest.fn()} busy={false} maxLength={2000} />);
  expect(() => fireEvent.keyDown(screen.getByLabelText("Mensaje"), { key: "Escape" })).not.toThrow();
});
