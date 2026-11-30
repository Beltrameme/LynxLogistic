// El remitente de la orden. S7: la lista de tiendas no trae los datos del
// vendedor; el remitente sugerido se pide de a una tienda, la elegida. T8:
// el nombre y el CUIT son los de la ficha, en solo lectura; el CP es
// editable, y si no es el cotizado no se puede seguir sin recotizar.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SenderPicker, SenderChoice } from "./SenderPicker";
import { authFetch } from "../../../lib/authFetch";

jest.mock("../../../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

// El último elemento (el lib de tsconfig es ES2020: sin Array.prototype.at).
const ultimo = <T,>(lista: T[]): T => lista[lista.length - 1];

const DIRECCION = { street: "Belgrano", number: "1234", city: "Banfield", province: "Buenos Aires", postalCode: "1828" };

const detalle = (address = DIRECCION, saved = true) => ({
  id: 5,
  name: "Mates del Sur",
  saved,
  addressHint: saved ? null : "Belgrano 1234, Banfield",
  sender: {
    name: "Mates del Sur SRL",
    phone: "1155550000",
    email: "ventas@mates.test",
    document: { type: "CUIT", number: "30712345679" },
    address,
  },
});

function serve(store: ReturnType<typeof detalle>) {
  const rutas: string[] = [];
  mockAuthFetch.mockImplementation(async (path: string) => {
    rutas.push(path);
    const body =
      path === "/v2/lynxpack/senders"
        ? { ok: true, stores: [{ id: 5, name: "Mates del Sur", saved: store.saved }], own: null }
        : { ok: true, store };
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  });
  return rutas;
}

beforeEach(() => mockAuthFetch.mockReset());

test("la tienda única se elige sola y su remitente sugerido se pide aparte", async () => {
  const rutas = serve(detalle({ ...DIRECCION, street: "", number: "", city: "", province: "" }, false));
  render(<SenderPicker postalCodeOrigin="1828" onChange={() => {}} />);

  await waitFor(() => expect(rutas).toContain("/v2/lynxpack/senders/5"));
  expect(await screen.findByText(/Belgrano 1234, Banfield/)).toBeInTheDocument();
  expect(screen.getByDisplayValue("1155550000")).toBeInTheDocument();
});

test("el nombre y el CUIT son los de la ficha, sin campo para cambiarlos", async () => {
  serve(detalle());
  const onChange = jest.fn();
  render(<SenderPicker postalCodeOrigin="1828" onChange={onChange} />);

  expect(await screen.findByText("Mates del Sur SRL")).toBeInTheDocument();
  expect(screen.getByText(/CUIT 30712345679/)).toBeInTheDocument();
  expect(screen.queryByLabelText("Nombre o razón social")).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Número (opcional)")).not.toBeInTheDocument();

  await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ storeId: 5 })));
  const elegido = ultimo(onChange.mock.calls)?.[0] as { sender: { name: string } };
  expect(elegido.sender.name).toBe("Mates del Sur SRL");
});

test("si el paquete sale de otro CP que el cotizado, no se sigue y se ofrece recotizar", async () => {
  serve(detalle());
  const onChange = jest.fn();
  const onRecotizar = jest.fn();
  render(<SenderPicker postalCodeOrigin="1824" onChange={onChange} onRecotizar={onRecotizar} />);

  // La tienda está en el 1828 y la cotización es desde el 1824.
  const recotizar = await screen.findByRole("button", { name: "Recotizar desde CP 1828" });
  expect(onChange).toHaveBeenLastCalledWith(null);
  fireEvent.click(recotizar);
  expect(onRecotizar).toHaveBeenCalledWith("1828");

  // Si en verdad sale del cotizado, se corrige el CP y se puede seguir.
  fireEvent.change(screen.getByLabelText("CP de origen"), { target: { value: "1824" } });
  await waitFor(() => expect(ultimo(onChange.mock.calls)?.[0]).not.toBeNull());
  const elegido = ultimo(onChange.mock.calls)?.[0] as Extract<SenderChoice, { storeId: number }>;
  expect(elegido.sender.address?.postalCode).toBe("1824");
});
