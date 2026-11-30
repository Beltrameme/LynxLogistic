// Domicilio del chofer: muestra el actual, busca, hay que elegir el
// resultado, guarda una dirección corta con sus coordenadas, y se borra.
import React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import HomeAddressEditor, { shortAddress } from "./HomeAddressEditor";
import { authFetch } from "../../lib/authFetch";

jest.mock("../../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

function respond(handler: (path: string, opts: any) => any) {
  mockAuthFetch.mockImplementation(async (path: string, opts: any = {}) => {
    const body = handler(path, opts);
    const status = body?.__status ?? 200;
    return { ok: status < 400, status, json: async () => body } as any;
  });
}

const CANDIDATOS = [
  { latitude: -34.65, longitude: -58.62, displayName: "Mitre 100, Morón, Buenos Aires, Argentina", address: "Mitre 100", locality: "Morón" },
  { latitude: -34.6, longitude: -58.37, displayName: "Mitre 100, CABA, Argentina", address: "Mitre 100", locality: "CABA" },
];

beforeEach(() => mockAuthFetch.mockReset());

test("dirección corta para guardar", () => {
  expect(shortAddress(CANDIDATOS[0], "mitre 100")).toBe("Mitre 100, Morón");
  expect(shortAddress({ ...CANDIDATOS[0], address: null, locality: null }, "x")).toBe("Mitre 100, Morón, Buenos Aires, Argentina");
});

test("sin domicilio: buscar, elegir y guardar", async () => {
  let saved: any = null;
  respond((path, opts) => {
    if (path.includes("/geo/search")) return { ok: true, candidates: CANDIDATOS };
    if (opts.method === "PUT") { saved = JSON.parse(opts.body); return { ok: true, home: { ...saved } }; }
    return { ok: true, home: { address: null, latitude: null, longitude: null } };
  });
  render(<HomeAddressEditor token="tok" path="/v2/driver-home/me" />);
  expect(await screen.findByText("Sin domicilio cargado")).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Dirección del domicilio"), { target: { value: "Mitre 100" } });
  fireEvent.click(screen.getByRole("button", { name: "Buscar" }));
  expect(mockAuthFetch.mock.calls[1][0]).toBe("/v2/driver-home/geo/search?direccion=Mitre%20100");
  // Con dos resultados no se elige solo: el botón de guardar aparece al elegir.
  await screen.findByText("Mitre 100, CABA, Argentina");
  expect(screen.queryByRole("button", { name: "Guardar domicilio" })).toBeNull();
  fireEvent.click(screen.getByText("Mitre 100, Morón, Buenos Aires, Argentina"));
  fireEvent.click(screen.getByRole("button", { name: "Guardar domicilio" }));

  expect(await screen.findByText("Domicilio guardado.")).toBeInTheDocument();
  expect(saved).toEqual({ address: "Mitre 100, Morón", latitude: -34.65, longitude: -58.62 });
  expect(screen.getByText("Mitre 100, Morón")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Ver en el mapa" })).toHaveAttribute("href", expect.stringContaining("mlat=-34.65"));
});

test("borrar el domicilio y errores del servidor", async () => {
  respond((path, opts) => {
    if (path.includes("/geo/search")) return { __status: 502, ok: false, error: "El buscador no responde" };
    if (opts.method === "PUT") return { ok: true, home: { address: null, latitude: null, longitude: null } };
    return { ok: true, home: { address: "Mitre 100, Morón", latitude: -34.65, longitude: -58.62 } };
  });
  render(<HomeAddressEditor token="tok" path="/v2/driver-home/12" />);
  expect(await screen.findByText("Mitre 100, Morón")).toBeInTheDocument();

  fireEvent.change(screen.getByLabelText("Dirección del domicilio"), { target: { value: "Otra 200" } });
  fireEvent.click(screen.getByRole("button", { name: "Buscar" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("El buscador no responde");

  fireEvent.click(screen.getByRole("button", { name: "Borrar" }));
  await waitFor(() => expect(screen.getByText("Sin domicilio cargado")).toBeInTheDocument());
  const put = mockAuthFetch.mock.calls.find((c: any) => c[1]?.method === "PUT") as any;
  expect(put[0]).toBe("/v2/driver-home/12");
  expect(JSON.parse(put[1].body)).toEqual({ address: null });
});
