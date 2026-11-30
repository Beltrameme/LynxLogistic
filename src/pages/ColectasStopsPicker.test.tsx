// Armado de colectas (informe de Lautaro puntos 6 y 7): buscar por cliente
// ofrece agregar todas sus tiendas, y en la habitual cada tienda puede no ir
// algunos días de los que sale la colecta.
import React, { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { StopsPicker, groupNames } from "./ColectasPage";

jest.mock("../context/AuthContext", () => ({ useAuth: () => ({ token: "t", permissions: [] }) }));

const STORES = [
  { id: 1, nombre_fantasia: "TEC IMPORT EROXIA/@", cliente: "TEC IMPORT" },
  { id: 2, nombre_fantasia: "TEC IMPORT GT/@", cliente: "TEC IMPORT" },
  { id: 3, nombre_fantasia: "TEC IMPORT VETTA/@", cliente: "TEC IMPORT" },
  { id: 4, nombre_fantasia: "STARWARE", cliente: null },
];
type Stop = { store_id: number; pickup_time: string | null; weekdays?: number[] | null };
let ultimo: Stop[] = [];
function Harness({ inicial = [], dayOptions }: { inicial?: Stop[]; dayOptions?: number[] }) {
  const [stops, setStops] = useState<Stop[]>(inicial);
  ultimo = stops;
  return <StopsPicker stops={stops} setStops={setStops} stores={STORES} dayOptions={dayOptions} />;
}

test("buscar un cliente ofrece agregar todas sus tiendas, y después solo las que faltan", () => {
  render(<Harness inicial={[{ store_id: 2, pickup_time: null }]} />);
  fireEvent.change(screen.getByLabelText("Buscar"), { target: { value: "tec" } });
  fireEvent.click(screen.getByRole("button", { name: "Agregar las 2 que faltan" }));
  expect(ultimo.map((s) => s.store_id).sort()).toEqual([1, 2, 3]);
  expect(screen.getByLabelText("Buscar")).toHaveValue("");
});

test("días por tienda: sacarle el sábado y volver a ponerlo deja «todos» (null)", () => {
  render(<Harness inicial={[{ store_id: 4, pickup_time: null, weekdays: null }]} dayOptions={[1, 2, 3, 4, 5, 6]} />);
  const dias = screen.getByRole("group", { name: "Días de STARWARE" });
  const sab = Array.from(dias.querySelectorAll("button")).find((b) => b.textContent === "Sáb")!;
  fireEvent.click(sab);
  expect(ultimo[0].weekdays).toEqual([1, 2, 3, 4, 5]);
  expect(screen.getByText(/no va todos los días/)).toBeInTheDocument();
  fireEvent.click(sab);
  expect(ultimo[0].weekdays).toBeNull();
});

test("el último día de una tienda no se puede sacar", () => {
  render(<Harness inicial={[{ store_id: 4, pickup_time: null, weekdays: [6] }]} dayOptions={[5, 6]} />);
  const dias = screen.getByRole("group", { name: "Días de STARWARE" });
  fireEvent.click(Array.from(dias.querySelectorAll("button")).find((b) => b.textContent === "Sáb")!);
  expect(ultimo[0].weekdays).toEqual([6]);
});

test("grupos de colectas: sin mayúsculas ni acentos, con la cantidad", () => {
  expect(groupNames([{ group_name: "TARDE" }, { group_name: "tarde" }, { group_name: "MAÑANERA" }, { group_name: null }]))
    .toEqual([{ name: "MAÑANERA", count: 1 }, { name: "TARDE", count: 2 }]);
});
