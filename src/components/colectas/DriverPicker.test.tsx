// Buscador de chofer de Colectas (informe de Lautaro punto 8) y el buscador
// de tiendas que se limpia al agregar (punto 9).
import React, { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { DriverPicker, filtrarChoferes, PickerDriver } from "./DriverPicker";
import { StopsPicker } from "../../pages/ColectasPage";

jest.mock("../../lib/authFetch", () => ({ authFetch: jest.fn() }));

const CHOFERES: PickerDriver[] = [
  { id: 1, username: "jgomez", first_name: "Julián", last_name: "Gómez" },
  { id: 2, username: "mperez", first_name: "María", last_name: "Pérez" },
  { id: 3, username: "moto14", first_name: null, last_name: null },
];

test("filtra por nombre, apellido o usuario, sin tildes ni mayúsculas, palabra por palabra", () => {
  expect(filtrarChoferes(CHOFERES, "julian").map((d) => d.id)).toEqual([1]);
  expect(filtrarChoferes(CHOFERES, "PEREZ maria").map((d) => d.id)).toEqual([2]);
  expect(filtrarChoferes(CHOFERES, "moto").map((d) => d.id)).toEqual([3]);
  expect(filtrarChoferes(CHOFERES, "  ").length).toBe(3);
  expect(filtrarChoferes(CHOFERES, "gomez perez")).toEqual([]);
});

function Envoltorio({ inicial = null as number | null, onChange = jest.fn() }) {
  const [valor, setValor] = useState<number | null>(inicial);
  return <DriverPicker drivers={CHOFERES} value={valor} onChange={(id) => { setValor(id); onChange(id); }} emptyLabel="— sin chofer —" ariaLabel="Chofer" />;
}

test("se escribe, se elige con el mouse y queda el nombre; «sin chofer» lo saca", () => {
  const onChange = jest.fn();
  render(<Envoltorio onChange={onChange} />);
  const campo = screen.getByRole("combobox", { name: "Chofer" });
  expect(campo).toHaveValue("");

  fireEvent.focus(campo);
  fireEvent.change(campo, { target: { value: "pérez" } });
  const opciones = screen.getAllByRole("option");
  expect(opciones.map((o) => o.textContent)).toEqual(["María Pérez"]);
  fireEvent.click(opciones[0]);
  expect(onChange).toHaveBeenLastCalledWith(2);
  expect(campo).toHaveValue("María Pérez");
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

  fireEvent.focus(campo);
  fireEvent.click(screen.getByRole("option", { name: "— sin chofer —" }));
  expect(onChange).toHaveBeenLastCalledWith(null);
  expect(campo).toHaveValue("");
});

test("con el teclado: flechas y Enter eligen; Escape cierra sin cambiar", () => {
  const onChange = jest.fn();
  render(<Envoltorio inicial={1} onChange={onChange} />);
  const campo = screen.getByRole("combobox", { name: "Chofer" });
  expect(campo).toHaveValue("Julián Gómez");

  fireEvent.focus(campo);
  fireEvent.change(campo, { target: { value: "ez" } });
  // «ez» está en Gómez y en Pérez: la flecha abajo pasa al segundo.
  expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Julián Gómez", "María Pérez"]);
  fireEvent.keyDown(campo, { key: "ArrowDown" });
  fireEvent.keyDown(campo, { key: "Enter" });
  expect(onChange).toHaveBeenLastCalledWith(2);

  fireEvent.focus(campo);
  fireEvent.change(campo, { target: { value: "jul" } });
  fireEvent.keyDown(campo, { key: "Escape" });
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(campo).toHaveValue("María Pérez");
});

test("deshabilitado no abre la lista", () => {
  render(<DriverPicker drivers={CHOFERES} value={null} onChange={() => {}} emptyLabel="— sin chofer —" ariaLabel="Chofer" disabled />);
  fireEvent.focus(screen.getByRole("combobox", { name: "Chofer" }));
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
});

test("al agregar una tienda se limpia la búsqueda y el cursor queda en el buscador", () => {
  const TIENDAS = [
    { id: 10, nombre_fantasia: "Mates del Sur", codigo_postal: "1828" },
    { id: 11, nombre_fantasia: "Mates Norte", codigo_postal: "1636" },
  ];
  function Armado() {
    const [stops, setStops] = useState<{ store_id: number; pickup_time: string | null }[]>([]);
    return <StopsPicker stops={stops} setStops={setStops} stores={TIENDAS} />;
  }
  render(<Armado />);
  const buscar = screen.getByLabelText("Buscar");
  fireEvent.change(buscar, { target: { value: "sur" } });
  expect(screen.getAllByRole("button", { name: "Agregar" })).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Agregar" }));

  expect(buscar).toHaveValue("");
  expect(document.activeElement).toBe(buscar);
  expect(screen.getByText(/Tiendas y horario de retiro/)).toHaveTextContent("· 1");
  // La que quedó sigue en la lista para agregar; la agregada ya no.
  expect(screen.getAllByRole("button", { name: "Agregar" })).toHaveLength(1);
});
