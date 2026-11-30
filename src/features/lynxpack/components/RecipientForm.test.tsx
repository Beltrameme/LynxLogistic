// El formulario de la orden. P2 (auditoría 31-oct): el valor declarado es
// el de la cotización, en solo lectura, y viaja tal cual. T8: si el
// remitente sale de otro CP que el cotizado, «Crear orden» queda
// deshabilitado (el precio es de otro envío) hasta recotizar o corregir el CP.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RecipientForm } from "./RecipientForm";
import { authFetch } from "../../../lib/authFetch";
import { LastQuote, RateResult } from "../types";

jest.mock("../../../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

// El último elemento (el lib de tsconfig es ES2020: sin Array.prototype.at).
const ultimo = <T,>(lista: T[]): T => lista[lista.length - 1];

const STORE = {
  id: 5,
  name: "Mates del Sur",
  saved: true,
  addressHint: null,
  sender: {
    name: "Mates del Sur SRL",
    phone: "1155550000",
    email: "ventas@mates.test",
    document: { type: "CUIT", number: "30712345679" },
    address: { street: "Belgrano", number: "1234", city: "Banfield", province: "Buenos Aires", postalCode: "1828" },
  },
};

const RATE: RateResult = { carrier: "correo", productType: "CP", deliveredType: "D", service: "Clásico", price: 5000, sla: "-" };

function serve() {
  mockAuthFetch.mockImplementation(async (path: string) => {
    const body =
      path === "/v2/lynxpack/senders"
        ? { ok: true, stores: [{ id: 5, name: "Mates del Sur", saved: true }], own: null }
        : path === "/v2/lynxpack/senders/5"
          ? { ok: true, store: STORE }
          : { ok: true, order: { id: "99" } };
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });
}

const escribir = (etiqueta: string, valor: string) =>
  fireEvent.change(ultimo(screen.getAllByLabelText(etiqueta)), { target: { value: valor } });

function destinatario() {
  escribir("Nombre y apellido", "Ana Pérez");
  escribir("Teléfono", "3410000000");
  escribir("Email", "ana@test.local");
  escribir("Calle", "Córdoba");
  escribir("Altura", "1000");
  escribir("Localidad", "Rosario");
  fireEvent.change(ultimo(screen.getAllByLabelText("Provincia")), { target: { value: "Santa Fe" } });
}

beforeEach(() => mockAuthFetch.mockReset());

test("el valor declarado es el de la cotización: en solo lectura, y la orden lo lleva", async () => {
  serve();
  const quote: LastQuote = {
    id: "7",
    createdAt: "2026-10-31T15:00:00Z",
    postalCodeOrigin: "1828",
    postalCodeDestination: "2000",
    declaredValue: 15000,
    rates: [],
  };
  const onCreated = jest.fn();
  render(<RecipientForm quote={quote} rate={RATE} onCreated={onCreated} onCancel={() => {}} />);
  await screen.findByText("Mates del Sur SRL");

  // No hay campo para cambiarlo: se muestra el cotizado.
  expect(screen.queryByLabelText("Valor declarado: precio del contenido ($)")).not.toBeInTheDocument();
  expect(screen.getByText(/15\.000/)).toBeInTheDocument();

  destinatario();
  const crear = screen.getByRole("button", { name: "Crear orden" });
  await waitFor(() => expect(crear).not.toBeDisabled());
  fireEvent.click(crear);

  await waitFor(() => expect(onCreated).toHaveBeenCalled());
  const alta = mockAuthFetch.mock.calls.find(([ruta]) => ruta === "/v2/lynxpack/orders");
  expect(JSON.parse(String(alta?.[1]?.body))).toEqual(expect.objectContaining({ quoteId: 7, declaredValue: 15000, storeId: 5 }));
});

test("un CP de origen distinto al cotizado deshabilita «Crear orden»", async () => {
  serve();
  const quote: LastQuote = {
    id: "7",
    createdAt: "2026-10-31T15:00:00Z",
    postalCodeOrigin: "1824",
    postalCodeDestination: "2000",
    rates: [],
  };
  render(<RecipientForm quote={quote} rate={RATE} onCreated={() => {}} onCancel={() => {}} />);
  await screen.findByText("Mates del Sur SRL");

  escribir("Valor declarado: precio del contenido ($)", "15000");
  destinatario();

  const crear = screen.getByRole("button", { name: "Crear orden" });
  expect(crear).toBeDisabled();

  // Con el CP del remitente igual al cotizado, se puede crear.
  fireEvent.change(screen.getByLabelText("CP de origen"), { target: { value: "1824" } });
  await waitFor(() => expect(crear).not.toBeDisabled());
});

test("recotizar desde el CP del remitente lleva el valor declarado de la cotización", async () => {
  mockAuthFetch.mockImplementation(async (path: string) => {
    const body =
      path === "/v2/lynxpack/senders"
        ? { ok: true, stores: [{ id: 5, name: "Mates del Sur", saved: true }], own: null }
        : path === "/v2/lynxpack/senders/5"
          ? { ok: true, store: STORE }
          : {
              ok: true,
              id: "8",
              createdAt: "2026-10-31T16:00:00Z",
              declaredValue: 15000,
              rates: [{ carrier: "correo", productType: "CP", deliveredType: "D", service: "Clásico", price: 5200 }],
            };
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });
  const quote: LastQuote = {
    id: "7",
    createdAt: "2026-10-31T15:00:00Z",
    postalCodeOrigin: "1824",
    postalCodeDestination: "2000",
    declaredValue: 15000,
    deliveredType: "D",
    dimensions: { weight: 1000, height: 10, width: 10, length: 10 },
    rates: [],
  };
  const onRequote = jest.fn();
  render(<RecipientForm quote={quote} rate={RATE} onCreated={() => {}} onCancel={() => {}} onRequote={onRequote} />);

  fireEvent.click(await screen.findByRole("button", { name: "Recotizar desde CP 1828" }));

  await waitFor(() => expect(onRequote).toHaveBeenCalled());
  const cotizar = mockAuthFetch.mock.calls.find(([ruta]) => ruta === "/v2/lynxpack/quotes");
  expect(JSON.parse(String(cotizar?.[1]?.body))).toEqual(
    expect.objectContaining({ postalCodeOrigin: "1828", declaredValue: 15000, mode: "single" })
  );
  expect(onRequote.mock.calls[0][0]).toEqual(expect.objectContaining({ id: "8", postalCodeOrigin: "1828", declaredValue: 15000 }));
});
