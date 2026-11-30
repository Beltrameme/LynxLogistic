import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import ReplyPreview from "./ReplyPreview";

test("disponible: muestra autor y fragmento", () => {
  render(<ReplyPreview authorName="Juan Pérez" body="¿Hoy hay colecta?" available />);
  expect(screen.getByText("Juan Pérez")).toBeInTheDocument();
  expect(screen.getByText("¿Hoy hay colecta?")).toBeInTheDocument();
});

test("no disponible: nunca muestra autor ni cuerpo, aunque lleguen por las dudas", () => {
  render(<ReplyPreview authorName="Juan Pérez" body="contenido sensible" available={false} />);
  expect(screen.getByText("Mensaje no disponible")).toBeInTheDocument();
  expect(screen.queryByText("Juan Pérez")).not.toBeInTheDocument();
  expect(screen.queryByText("contenido sensible")).not.toBeInTheDocument();
});

test("con onCancel: muestra el botón de cancelar y lo dispara sin disparar onClick", () => {
  const onCancel = jest.fn();
  const onClick = jest.fn();
  render(<ReplyPreview authorName="Juan" body="hola" available onCancel={onCancel} onClick={onClick} />);
  fireEvent.click(screen.getByLabelText("Cancelar respuesta"));
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(onClick).not.toHaveBeenCalled();
});

test("sin onCancel: no muestra el botón de cancelar", () => {
  render(<ReplyPreview authorName="Juan" body="hola" available />);
  expect(screen.queryByLabelText("Cancelar respuesta")).not.toBeInTheDocument();
});

test("clickeable (con onClick y disponible): responde a Enter y a Espacio, es accesible por teclado", () => {
  const onClick = jest.fn();
  render(<ReplyPreview authorName="Juan" body="hola" available onClick={onClick} />);
  const boton = screen.getByRole("button", { name: /Ir al mensaje citado de Juan/ });
  expect(boton).toHaveAttribute("tabIndex", "0");
  fireEvent.keyDown(boton, { key: "Enter" });
  fireEvent.keyDown(boton, { key: " " });
  fireEvent.click(boton);
  expect(onClick).toHaveBeenCalledTimes(3);
});

test("no disponible: nunca es clickeable aunque venga onClick", () => {
  const onClick = jest.fn();
  render(<ReplyPreview available={false} onClick={onClick} />);
  expect(screen.queryByRole("button", { name: /Ir al mensaje citado/ })).not.toBeInTheDocument();
});
