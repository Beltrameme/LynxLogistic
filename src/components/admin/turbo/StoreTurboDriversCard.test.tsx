// Choferes asignados por tienda: la respuesta de una tienda que llega tarde no
// pisa la de la que se eligió después.
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import StoreTurboDriversCard from "./StoreTurboDriversCard";

const STORES = { ok: true, stores: [{ id: 1, nombre_fantasia: "Tienda A", active: true }, { id: 2, nombre_fantasia: "Tienda B", active: true }] };
const DRIVERS = { ok: true, drivers: [{ id: 10, username: "ana", first_name: "Ana", last_name: "Sur" }, { id: 20, username: "beto", first_name: "Beto", last_name: "Norte" }] };
const assigned = (id: number, username: string, first: string) => ({ driver_id: id, priority: 1, username, first_name: first, last_name: null, vehiculo: null, turbo_enabled: true, active: true });

// Un `req` falso: cada camino tiene su respuesta, y las de `pendientes` quedan
// colgadas hasta que la prueba las suelta.
function fakeReq(pendientes: Record<string, (v: any) => void> = {}, colgar: string[] = []) {
  const calls: { path: string; init?: RequestInit }[] = [];
  const req = jest.fn((path: string, init?: RequestInit) => {
    calls.push({ path, init });
    if (colgar.includes(`${init?.method ?? "GET"} ${path}`)) return new Promise((r) => { pendientes[`${init?.method ?? "GET"} ${path}`] = r; });
    if (path === "/v2/turbo/stores") return Promise.resolve(STORES);
    if (path === "/v2/routes/drivers") return Promise.resolve(DRIVERS);
    if (path === "/v2/turbo/store-drivers") return Promise.resolve({ ok: true, stores: [] });
    if (path === "/v2/turbo/store-drivers/1") return Promise.resolve({ ok: true, drivers: [assigned(10, "ana", "Ana")] });
    if (path === "/v2/turbo/store-drivers/2") return Promise.resolve({ ok: true, drivers: [assigned(20, "beto", "Beto")] });
    return Promise.resolve({ ok: true });
  });
  return { req, calls };
}

const storeSelect = () => document.getElementById("std-store") as HTMLSelectElement;

test("elegir A y enseguida B: la lista de A que llega tarde no queda bajo B", async () => {
  const pendientes: Record<string, (v: any) => void> = {};
  const { req, calls } = fakeReq(pendientes, ["GET /v2/turbo/store-drivers/1"]);
  render(<StoreTurboDriversCard req={req} />);
  await screen.findByRole("option", { name: "Tienda B" });

  fireEvent.change(storeSelect(), { target: { value: "1" } });
  fireEvent.change(storeSelect(), { target: { value: "2" } });
  expect(await screen.findByText("Beto")).toBeInTheDocument();

  await act(async () => { pendientes["GET /v2/turbo/store-drivers/1"]({ ok: true, drivers: [assigned(10, "ana", "Ana")] }); });
  expect(screen.getByText("Beto")).toBeInTheDocument();
  expect(screen.queryByText("Ana")).not.toBeInTheDocument();

  // y al guardar, B se queda con sus choferes
  fireEvent.click(screen.getByRole("button", { name: "Quitar" }));
  fireEvent.change(document.getElementById("std-add") as HTMLSelectElement, { target: { value: "20" } });
  fireEvent.click(screen.getByRole("button", { name: "Agregar" }));
  fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
  await waitFor(() => expect(calls.some((c) => c.init?.method === "PUT")).toBe(true));
  const put = calls.find((c) => c.init?.method === "PUT")!;
  expect(put.path).toBe("/v2/turbo/store-drivers/2");
  expect(JSON.parse(String(put.init!.body))).toEqual({ driver_ids: [20] });
});

test("mientras guarda, no se puede cambiar de tienda", async () => {
  const pendientes: Record<string, (v: any) => void> = {};
  const { req } = fakeReq(pendientes, ["PUT /v2/turbo/store-drivers/2"]);
  render(<StoreTurboDriversCard req={req} />);
  await screen.findByRole("option", { name: "Tienda B" });
  fireEvent.change(storeSelect(), { target: { value: "2" } });
  await screen.findByText("Beto");
  fireEvent.click(screen.getByRole("button", { name: "Quitar" }));
  fireEvent.click(screen.getByRole("button", { name: "Guardar" }));
  await waitFor(() => expect(storeSelect()).toBeDisabled());
  await act(async () => { pendientes["PUT /v2/turbo/store-drivers/2"]({ ok: true, drivers: [] }); });
  await waitFor(() => expect(storeSelect()).not.toBeDisabled());
});
