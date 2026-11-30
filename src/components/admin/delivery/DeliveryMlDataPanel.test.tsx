// Panel de datos de Mercado Libre en el detalle de Delivery: colapsado por
// defecto, pide /ml-data solo al expandir, no repite el pedido si ya lo
// tiene, y distingue envío sin datos ML / sin permiso / error real.
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import DeliveryMlDataPanel from "./DeliveryMlDataPanel";
import { authFetch } from "../../../lib/authFetch";

jest.mock("../../../lib/authFetch", () => ({ authFetch: jest.fn() }));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

function reply(status: number, body: any) {
  mockAuthFetch.mockResolvedValue({ ok: status < 400, status, json: async () => body } as any);
}

beforeEach(() => {
  mockAuthFetch.mockReset();
});

const abrir = () => fireEvent.click(screen.getByRole("button", { name: /Información Mercado Libre/ }));

test("colapsado por defecto: no pide /ml-data hasta expandir", async () => {
  reply(200, { ok: true, ml_data: {} });
  render(<DeliveryMlDataPanel deliveryId={1} token="tok" />);
  expect(mockAuthFetch).not.toHaveBeenCalled();
  abrir();
  expect(mockAuthFetch).toHaveBeenCalledWith("/v2/deliveries/1/ml-data", { token: "tok" });
  await screen.findByText("Promesa de entrega");
});

test("delivery con datos completos: muestra promesa, peso en kg, dimensiones y tracking adicional", async () => {
  reply(200, {
    ok: true,
    ml_data: {
      weight: 15400,
      dimensions: "35.0x30.0x26.0",
      items_quantity: 7,
      estimated_delivery_date: "2026-11-03T10:00:00-03:00",
      logistic_type: "self_service",
      tracking_number: "CNKC35XUBRKEVFCBX4CXCWZ35M",
      date_first_printed: "2026-11-02T12:09:06.316-03:00",
      shipping_cost: 2216.3,
      declared_value: null,
      geolocation_type: "ROOFTOP",
    },
  });
  render(<DeliveryMlDataPanel deliveryId={792829} token="tok" />);
  abrir();
  expect(await screen.findByText(/15[.,]4\s*kg/)).toBeInTheDocument();
  expect(screen.getByText("35 × 30 × 26 cm")).toBeInTheDocument();
  expect(screen.getByText("7")).toBeInTheDocument();
  expect(screen.getByText("Flex (self_service)")).toBeInTheDocument();
  expect(screen.getByText("CNKC35XUBRKEVFCBX4CXCWZ35M")).toBeInTheDocument();
  expect(screen.getByText(/03\/11\/2026.*ART/)).toBeInTheDocument();
  // La info complementaria sigue colapsada hasta que se pide.
  expect(screen.queryByText("Costo de envío ML")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Información complementaria/ }));
  expect(await screen.findByText("Costo de envío ML")).toBeInTheDocument();
  expect(screen.getByText(/\$\s*2[.,]216,30|ARS\s*2[.,]216,30/)).toBeInTheDocument();
});

test("campos nulos: cada bloque muestra un guion, nada rompe", async () => {
  reply(200, {
    ok: true,
    ml_data: {
      weight: null,
      dimensions: null,
      items_quantity: null,
      estimated_delivery_date: null,
      logistic_type: null,
      tracking_number: null,
      date_first_printed: null,
    },
  });
  render(<DeliveryMlDataPanel deliveryId={2} token="tok" />);
  abrir();
  await screen.findByText("Promesa de entrega");
  expect(screen.getAllByText("—").length).toBeGreaterThan(0);
});

test("delivery que no viene de Mercado Libre: 404, estado vacío explícito", async () => {
  reply(404, { ok: false, error: "El Delivery no tiene datos de Mercado Libre" });
  render(<DeliveryMlDataPanel deliveryId={3} token="tok" />);
  abrir();
  expect(await screen.findByText(/no proviene de Mercado Libre/)).toBeInTheDocument();
});

test("sin permiso (403): mensaje distinto al de error genérico", async () => {
  reply(403, { ok: false, error: "Sin permiso db_access" });
  render(<DeliveryMlDataPanel deliveryId={4} token="tok" />);
  abrir();
  expect(await screen.findByText(/No tenés permiso/)).toBeInTheDocument();
});

test("error del endpoint (500): muestra el mensaje de error", async () => {
  reply(500, { ok: false, error: "Error interno" });
  render(<DeliveryMlDataPanel deliveryId={5} token="tok" />);
  abrir();
  expect(await screen.findByText("Error interno")).toBeInTheDocument();
});

test("no repite el pedido si se colapsa y se vuelve a expandir", async () => {
  reply(200, { ok: true, ml_data: { weight: 1000 } });
  render(<DeliveryMlDataPanel deliveryId={6} token="tok" />);
  abrir();
  await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(1));
  abrir(); // colapsa
  abrir(); // vuelve a expandir
  await waitFor(() => expect(screen.getByText(/1\s*kg/)).toBeInTheDocument());
  expect(mockAuthFetch).toHaveBeenCalledTimes(1);
});

test("cambiar de Delivery con el panel ya expandido pide los datos del nuevo", async () => {
  reply(200, { ok: true, ml_data: { weight: 1000 } });
  const { rerender } = render(<DeliveryMlDataPanel deliveryId={7} token="tok" />);
  abrir();
  await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(1));

  reply(200, { ok: true, ml_data: { weight: 2000 } });
  rerender(<DeliveryMlDataPanel deliveryId={8} token="tok" />);
  // Al cambiar de delivery el panel se colapsa: no hay un segundo pedido todavía.
  expect(mockAuthFetch).toHaveBeenCalledTimes(1);
  abrir();
  await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(2));
  expect(mockAuthFetch).toHaveBeenLastCalledWith("/v2/deliveries/8/ml-data", { token: "tok" });
});

test("dimensiones con varios ítems (separadas por '|'): formatea cada grupo, preserva el orden", async () => {
  reply(200, { ok: true, ml_data: { dimensions: "35.0x30.0x26.0 | 13.0x45.0x70.0" } });
  render(<DeliveryMlDataPanel deliveryId={9} token="tok" />);
  abrir();
  expect(await screen.findByText("35 × 30 × 26 cm · 13 × 45 × 70 cm")).toBeInTheDocument();
});

test("botón de copiar tracking usa el clipboard y muestra confirmación", async () => {
  const writeText = jest.fn().mockResolvedValue(undefined);
  Object.assign(navigator, { clipboard: { writeText } });
  reply(200, { ok: true, ml_data: { tracking_number: "ABC123TRACK" } });
  render(<DeliveryMlDataPanel deliveryId={10} token="tok" />);
  abrir();
  const botonCopiar = await screen.findByRole("button", { name: /Copiar/ });
  fireEvent.click(botonCopiar);
  expect(writeText).toHaveBeenCalledWith("ABC123TRACK");
  expect(await screen.findByText("Copiado")).toBeInTheDocument();
});
