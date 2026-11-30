// La localidad de una dirección (auditoría 31-oct, P6c): con Andreani se
// elige de las del CP en su padrón; con Correo se escribe.
import React, { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LocalityField } from "./LocalityField";
import { authFetch } from "../../../lib/authFetch";
import { Carrier } from "../types";

jest.mock("../../../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

function Campo({ carrier, inicial = "" }: { carrier: Carrier; inicial?: string }) {
  const [valor, setValor] = useState(inicial);
  return (
    <>
      <LocalityField label="Localidad" carrier={carrier} postalCode="1846" value={valor} onChange={setValor} />
      <output data-testid="valor">{valor}</output>
    </>
  );
}

beforeEach(() => {
  mockAuthFetch.mockReset();
  mockAuthFetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, padron: true, localities: ["Adrogué", "José Mármol"] }),
  } as unknown as Response);
});

test("con Andreani, la localidad se elige de las del CP en el padrón", async () => {
  render(<Campo carrier="andreani" />);

  expect(await screen.findByRole("option", { name: "José Mármol" })).toBeInTheDocument();
  expect(mockAuthFetch.mock.calls[0][0]).toBe("/v2/lynxpack/localities?postalCode=1846&carrier=andreani");

  fireEvent.change(screen.getByLabelText("Localidad"), { target: { value: "Adrogué" } });
  expect(screen.getByTestId("valor").textContent).toBe("Adrogué");
});

test("lo ya cargado se ajusta a como lo escribe el padrón", async () => {
  render(<Campo carrier="andreani" inicial="adrogue" />);

  await waitFor(() => expect(screen.getByTestId("valor").textContent).toBe("Adrogué"));
});

test("con Correo no hay padrón: la localidad se escribe y no se consulta nada", async () => {
  render(<Campo carrier="correo" />);

  fireEvent.change(screen.getByLabelText("Localidad"), { target: { value: "Funes" } });
  expect(screen.getByTestId("valor").textContent).toBe("Funes");
  expect(mockAuthFetch).not.toHaveBeenCalled();
});
