// Horario del GPS (Choferes en vivo): se lee la franja, se edita (también una
// que cruza la medianoche) y se guarda entera con PUT; lo inválido no se manda.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import GpsFranjaCard from "./GpsFranjaCard";
import { authFetch } from "../../lib/authFetch";

jest.mock("../../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

type Call = { path: string; method: string; body: any };
const GUARDADA = { activo: true, desde: "07:00", hasta: "22:00", updated_by: "mariano", updated_at: "2026-10-31T12:00:00Z" };

function serve({ putStatus = 200, putError = "" } = {}) {
  const calls: Call[] = [];
  let saved: any = { ...GUARDADA };
  mockAuthFetch.mockImplementation(async (path: string, init: any = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, method, body });
    if (method === "PUT") {
      if (putStatus >= 400) return { ok: false, status: putStatus, json: async () => ({ ok: false, error: putError }) } as any;
      saved = { ...saved, ...body, updated_by: "admin" };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, config: saved }) } as any;
  });
  return calls;
}

const desde = () => screen.getByLabelText("Desde") as HTMLInputElement;
const hasta = () => screen.getByLabelText("Hasta") as HTMLInputElement;
const guardar = () => screen.getByRole("button", { name: "Guardar horario" }) as HTMLButtonElement;

beforeEach(() => mockAuthFetch.mockReset());

test("muestra la franja guardada y lo que hace", async () => {
  serve();
  render(<GpsFranjaCard token="tok" />);
  await waitFor(() => expect(desde().value).toBe("07:00"));
  expect(hasta().value).toBe("22:00");
  expect(screen.getByRole("checkbox", { name: /Apagar el GPS fuera del horario/ })).toBeChecked();
  expect(screen.getByText("Fuera de este horario el GPS de los choferes se apaga, salvo que tengan un recorrido o un Turbo en curso.")).toBeInTheDocument();
  expect(screen.getByText(/Último cambio: .*mariano/)).toBeInTheDocument();
  expect(guardar()).toBeDisabled();
  expect(mockAuthFetch).toHaveBeenCalledWith("/v2/driver-locations/config", expect.objectContaining({ token: "tok", method: "GET" }));
});

test("una franja que cruza la medianoche se avisa y se guarda entera con PUT", async () => {
  const calls = serve();
  render(<GpsFranjaCard token="tok" />);
  await waitFor(() => expect(desde().value).toBe("07:00"));
  fireEvent.change(desde(), { target: { value: "22:00" } });
  fireEvent.change(hasta(), { target: { value: "06:00" } });
  expect(screen.getByText(/Cruza la medianoche: de las 22:00 a las 06:00 del día siguiente/)).toBeInTheDocument();
  expect(guardar()).toBeEnabled();
  fireEvent.click(guardar());
  expect(await screen.findByText("Horario guardado")).toBeInTheDocument();
  const put = calls.find((c) => c.method === "PUT")!;
  expect(put.path).toBe("/v2/driver-locations/config");
  expect(put.body).toEqual({ activo: true, desde: "22:00", hasta: "06:00" });
  expect(guardar()).toBeDisabled();
});

test("destildar el horario se guarda; con las dos horas iguales no se puede guardar", async () => {
  const calls = serve();
  render(<GpsFranjaCard token="tok" />);
  await waitFor(() => expect(desde().value).toBe("07:00"));
  fireEvent.change(hasta(), { target: { value: "07:00" } });
  expect(screen.getByText(/no pueden ser iguales/)).toBeInTheDocument();
  expect(guardar()).toBeDisabled();
  fireEvent.change(hasta(), { target: { value: "22:00" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /Apagar el GPS fuera del horario/ }));
  expect(screen.getByText(/Destildado, el GPS va todo el día/)).toBeInTheDocument();
  fireEvent.click(guardar());
  await screen.findByText("Horario guardado");
  expect(calls.filter((c) => c.method === "PUT").map((c) => c.body)).toEqual([{ activo: false, desde: "07:00", hasta: "22:00" }]);
});

test("si el servidor rechaza, se muestra su mensaje y la franja queda como se editó", async () => {
  serve({ putStatus: 400, putError: "desde debe tener el formato HH:MM (00:00 a 23:59)" });
  render(<GpsFranjaCard token="tok" />);
  await waitFor(() => expect(desde().value).toBe("07:00"));
  fireEvent.change(desde(), { target: { value: "08:30" } });
  fireEvent.click(guardar());
  expect(await screen.findByRole("alert")).toHaveTextContent("desde debe tener el formato HH:MM");
  expect(desde().value).toBe("08:30");
  expect(screen.queryByText("Horario guardado")).not.toBeInTheDocument();
});

test("sin permiso (403), la tarjeta lo dice en vez de quedar cargando", async () => {
  mockAuthFetch.mockResolvedValue({ ok: false, status: 403, json: async () => ({ ok: false, error: "Acceso denegado" }) } as any);
  render(<GpsFranjaCard token="tok" />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Acceso denegado");
  expect(screen.queryByLabelText("Desde")).not.toBeInTheDocument();
});
