// Selección múltiple con buscador: abrir/cerrar, elegir varios sin cerrar,
// chips removibles, +N, búsqueda que conserva lo elegido y teclado.
import React, { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import MultiSelectFilter, { MultiSelectOption } from "./MultiSelectFilter";

const OPTIONS: MultiSelectOption[] = [
  { value: "1", label: "Almacén Córdoba" },
  { value: "2", label: "Bazar Norte" },
  { value: "3", label: "Casa Sur" },
  { value: "4", label: "Depósito Oeste" },
];

function Harness({ initial = [] as string[], disabled = false, onChange = (_: string[]) => {} }) {
  const [selected, setSelected] = useState<string[]>(initial);
  return (
    <div>
      <MultiSelectFilter
        label="Tiendas"
        options={OPTIONS}
        selected={selected}
        disabled={disabled}
        onChange={(next) => {
          setSelected(next);
          onChange(next);
        }}
      />
      <button type="button">afuera</button>
      <output data-testid="value">{selected.join(",")}</output>
    </div>
  );
}

const combobox = () => screen.getByRole("combobox", { name: "Tiendas" });
const open = () => fireEvent.mouseDown(combobox());
const search = () => screen.getByRole("textbox", { name: "Buscar en Tiendas" });
const option = (name: string) => screen.getByRole("option", { name: new RegExp(name) });
const value = () => screen.getByTestId("value").textContent;

test("abre con el buscador enfocado y elige varios sin cerrarse", () => {
  render(<Harness />);
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  open();
  expect(screen.getByRole("listbox")).toBeInTheDocument();
  expect(search()).toHaveFocus();

  fireEvent.click(option("Bazar Norte"));
  fireEvent.click(option("Almacén Córdoba"));
  expect(screen.getByRole("listbox")).toBeInTheDocument();
  // El orden sigue el de las opciones, no el de los clics.
  expect(value()).toBe("1,2");
  expect(option("Bazar Norte")).toHaveAttribute("aria-selected", "true");
  expect(screen.getByText("2 seleccionados")).toBeInTheDocument();
});

test("buscar filtra sin tildes ni mayúsculas y conserva lo ya elegido", () => {
  render(<Harness initial={["3"]} />);
  open();
  fireEvent.change(search(), { target: { value: "cordoba" } });
  const list = screen.getByRole("listbox");
  expect(within(list).getAllByRole("option")).toHaveLength(1);
  fireEvent.click(option("Almacén Córdoba"));
  expect(value()).toBe("1,3");

  fireEvent.change(search(), { target: { value: "zzz" } });
  expect(screen.getByText("Sin resultados")).toBeInTheDocument();
  expect(value()).toBe("1,3");
});

test("chips removibles, +N cuando no entran y × para limpiar todo", () => {
  render(<Harness initial={["1", "2", "3", "4"]} />);
  const field = combobox();
  expect(within(field).getByText("Almacén Córdoba")).toBeInTheDocument();
  expect(within(field).getByText("Bazar Norte")).toBeInTheDocument();
  expect(within(field).getByText("+2")).toBeInTheDocument();
  expect(field).toHaveAttribute("title", "Almacén Córdoba, Bazar Norte, Casa Sur, Depósito Oeste");

  fireEvent.click(screen.getByRole("button", { name: "Quitar Bazar Norte" }));
  expect(value()).toBe("1,3,4");
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument(); // quitar un chip no abre

  fireEvent.click(screen.getByRole("button", { name: "Limpiar Tiendas" }));
  expect(value()).toBe("");
  expect(within(combobox()).getByText("Todos")).toBeInTheDocument();
});

test("teclado: abrir, recorrer, marcar, Backspace y Escape", () => {
  render(<Harness />);
  const field = combobox();
  field.focus();
  fireEvent.keyDown(field, { key: "Enter" });
  expect(search()).toHaveFocus();

  fireEvent.keyDown(search(), { key: "ArrowDown" });
  fireEvent.keyDown(search(), { key: "ArrowDown" });
  expect(search()).toHaveAttribute("aria-activedescendant", option("Casa Sur").id);
  fireEvent.keyDown(search(), { key: "Enter" });
  fireEvent.keyDown(search(), { key: "ArrowUp" });
  fireEvent.keyDown(search(), { key: "Enter" });
  expect(value()).toBe("2,3");

  fireEvent.keyDown(search(), { key: "Backspace" }); // búsqueda vacía: quita el último
  expect(value()).toBe("2");

  fireEvent.keyDown(search(), { key: "Escape" });
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(field).toHaveFocus();
  expect(value()).toBe("2");
});

test("clic afuera cierra y conserva la selección", () => {
  render(<Harness initial={["4"]} />);
  open();
  fireEvent.mouseDown(screen.getByRole("button", { name: "afuera" }));
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(value()).toBe("4");
});

test("deshabilitado no abre", () => {
  render(<Harness disabled />);
  open();
  fireEvent.keyDown(combobox(), { key: "Enter" });
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(combobox()).toHaveAttribute("aria-disabled", "true");
});
