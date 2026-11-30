// Cotizar uno a uno: el valor declarado es parte de la cotización (auditoría
// 31-oct, P2). Sin él no se cotiza; con él, viaja en el pedido y queda en la
// cotización de la que sale la orden.
import React, { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ManualQuotePanel } from "./ManualQuotePanel";
import { authFetch } from "../../../lib/authFetch";
import { RateForm } from "../types";

jest.mock("../../../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const VACIO: RateForm = {
  postalCodeOrigin: "",
  postalCodeDestination: "",
  deliveredType: "D",
  weight: "",
  height: "",
  width: "",
  length: "",
  declaredValue: "",
};

// El formulario vive en la página: acá, en un envoltorio con su estado.
function Panel({ setLastQuote }: { setLastQuote: jest.Mock }) {
  const [form, setForm] = useState<RateForm>(VACIO);

  return (
    <ManualQuotePanel
      form={form}
      setForm={setForm}
      loading={false}
      setLoading={jest.fn()}
      batchLoading={false}
      setError={jest.fn()}
      setResults={jest.fn()}
      setHistory={jest.fn()}
      setLastQuote={setLastQuote}
    />
  );
}

const escribir = (etiqueta: string, valor: string) =>
  fireEvent.change(screen.getByLabelText(etiqueta), { target: { value: valor } });

test("sin valor declarado no se cotiza; con él, va en el pedido y en la cotización de la orden", async () => {
  mockAuthFetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      ok: true,
      id: "7",
      createdAt: "2026-10-31T15:00:00Z",
      declaredValue: 15000,
      rates: [{ carrier: "correo", productType: "CP", deliveredType: "D", service: "Clásico", price: 5000 }],
    }),
  } as unknown as Response);

  const setLastQuote = jest.fn();
  render(<Panel setLastQuote={setLastQuote} />);

  escribir("CP origen", "1824");
  escribir("CP destino", "2000");
  escribir("Peso gramos", "1000");
  escribir("Alto cm", "10");
  escribir("Ancho cm", "10");
  escribir("Largo cm", "10");

  const cotizar = screen.getByRole("button", { name: "Cotizar" });
  expect(cotizar).toBeDisabled();

  escribir("Valor declarado: precio del contenido ($)", "15000");
  expect(cotizar).not.toBeDisabled();
  fireEvent.click(cotizar);

  await waitFor(() => expect(setLastQuote).toHaveBeenCalledWith(expect.objectContaining({ id: "7", declaredValue: 15000 })));

  const [ruta, init] = mockAuthFetch.mock.calls[0];
  expect(ruta).toBe("/v2/lynxpack/quotes");
  expect(JSON.parse(String(init?.body))).toEqual(expect.objectContaining({ declaredValue: 15000, mode: "single" }));
});
