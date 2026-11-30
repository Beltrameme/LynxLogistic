// Planilla de En vivo (informe de Lautaro puntos 5 y 12): una fila por
// cliente, una columna por pasada, agrupados por el chofer de la primera.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PlanillaView } from "./PlanillaView";
import { TiendaPasadas, groupPlanilla } from "./enVivoGroups";

const base = { reconciliation_status: "PENDIENTE" as const, declared_source: null, declarado_chofer: null };
const INSU: TiendaPasadas = {
  store_id: 7, store_name: "INSUOFFICE", esperadas: 2, con_colecta: 1,
  pasadas: [
    { ...base, template_id: 1, template_name: "CAMIONETA 2", departure_id: 11, departure_time: "10:00:00", route_id: 1, stop_id: 100, driver_id: 5, driver_name: "Ana Paz", declared_count: null },
    { template_id: 2, template_name: "TARDE 48", departure_id: 22, departure_time: "12:00:00", route_id: null, stop_id: null },
  ],
  agrega: [], current_total: 96, conciliado_tienda: 0, remanente: 96, declarado: null,
  estado: "FALTA_PASADA", completo: false, avisos: ["Falta la pasada de 12:00 (TARDE 48)", "Quedan 96 envíos de Current sin conciliar"],
};
const STARWARE: TiendaPasadas = {
  store_id: 8, store_name: "STARWARE", esperadas: 1, con_colecta: 1,
  pasadas: [{ ...base, template_id: 1, template_name: "CAMIONETA 2", departure_id: 11, departure_time: "10:00:00", route_id: 1, stop_id: 101, driver_id: 5, driver_name: "Ana Paz", declared_count: null }],
  agrega: [], current_total: 0, conciliado_tienda: 0, remanente: 0, declarado: null,
  estado: "SIN_DECLARAR", completo: false, avisos: ["Pasada de 10:00 (CAMIONETA 2) sin declarar"],
};
const LISTO: TiendaPasadas = {
  store_id: 9, store_name: "ZETA", esperadas: 1, con_colecta: 1,
  pasadas: [{ ...base, template_id: 3, template_name: "TARDE 1", departure_id: 33, departure_time: "14:00:00", route_id: 2, stop_id: 300, driver_id: 6, driver_name: "Beto", declared_count: 12, declared_source: "MOBILE", reconciliation_status: "APROBADA", reconciliation_amount: 12 }],
  agrega: [], current_total: 12, conciliado_tienda: 12, remanente: 0, declarado: 12,
  estado: "COMPLETO", completo: true, avisos: [],
};
const SIN: TiendaPasadas = {
  store_id: 10, store_name: "SOLA", esperadas: 1, con_colecta: 0,
  pasadas: [{ template_id: 4, template_name: "SÁBADO 1", departure_id: 44, departure_time: "09:00:00", route_id: null, stop_id: null }],
  agrega: [], current_total: 0, conciliado_tienda: 0, remanente: 0, declarado: null,
  estado: "FALTA_PASADA", completo: false, avisos: ["Falta la pasada de 09:00 (SÁBADO 1)"],
};

test("agrupa por el chofer de la primera pasada; sin colecta va al final", () => {
  const g = groupPlanilla([SIN, LISTO, STARWARE, INSU]);
  expect(g.map((x) => x.titulo)).toEqual(["Ana Paz", "Beto", "Sin colecta ese día"]);
  expect(g[0].tiendas.map((t) => t.store_name)).toEqual(["STARWARE", "INSUOFFICE"]);
});

test("falta, cargar con Enter (y bajar a la fila siguiente), y lo ya declarado se corrige con el modal", async () => {
  const req = jest.fn(async () => ({ ok: true, history: [] }));
  const onChanged = jest.fn();
  render(<PlanillaView grupos={groupPlanilla([INSU, STARWARE, LISTO])} canEdit req={req} onChanged={onChanged} onOpenStore={() => {}} />);

  expect(screen.getByText("Falta")).toBeInTheDocument();
  expect(screen.getByText("Falta la pasada de 12:00 (TARDE 48)")).toBeInTheDocument();
  expect(screen.getByText("✓ Completo")).toBeInTheDocument();
  expect(screen.getByText(/1 de 3/)).toBeInTheDocument();

  const insu = screen.getByLabelText("Cantidad de INSUOFFICE · 10:00 · CAMIONETA 2");
  const star = screen.getByLabelText("Cantidad de STARWARE · 10:00 · CAMIONETA 2");
  insu.focus();
  fireEvent.change(insu, { target: { value: "48" } });
  fireEvent.keyDown(insu, { key: "Enter" });
  await waitFor(() => expect(req).toHaveBeenCalledWith("/v2/routes/1/stops/100/declare-count", expect.objectContaining({ method: "PUT" })));
  expect(JSON.parse((req.mock.calls[0] as any)[1].body)).toEqual({ count: 48, expected_count: null });
  expect(document.activeElement).toBe(star);
  // Salir del campo no manda la misma cantidad dos veces.
  fireEvent.blur(insu);
  expect(req.mock.calls.filter((c: any) => c[0].endsWith("/declare-count"))).toHaveLength(1);
  await waitFor(() => expect(onChanged).toHaveBeenCalled());

  fireEvent.click(screen.getByRole("button", { name: "Corregir ZETA 14:00 · TARDE 1" }));
  expect(await screen.findByText(/Correg/)).toBeInTheDocument();
});

test("sin permiso de coordinar: solo se ve, no hay campos", () => {
  render(<PlanillaView grupos={groupPlanilla([INSU])} canEdit={false} req={jest.fn()} onChanged={() => {}} onOpenStore={() => {}} />);
  expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
  expect(screen.getByText("Sin informar")).toBeInTheDocument();
});

test("agrupar por cliente (puntos 6) y por grupo de colectas (punto 10), con subtotales", () => {
  const conCliente = (t: TiendaPasadas, cliente: string | null): TiendaPasadas => ({ ...t, cliente });
  const porCliente = groupPlanilla([conCliente(INSU, "GENESIS"), conCliente(STARWARE, "GENESIS"), conCliente(LISTO, null)], "cliente");
  expect(porCliente.map((g) => g.titulo)).toEqual(["GENESIS", "Tiendas sin cliente cargado"]);
  expect(porCliente[0]).toMatchObject({ current: 96, remanente: 96, completos: 0, declarado: null });
  expect(porCliente[1]).toMatchObject({ current: 12, remanente: 0, completos: 1, declarado: 12 });

  const grupo = (t: TiendaPasadas, g: string | null): TiendaPasadas => ({ ...t, pasadas: t.pasadas.map((p) => ({ ...p, template_group: g })) });
  const porGrupo = groupPlanilla([grupo(INSU, "CAMIONETA"), grupo(STARWARE, "CAMIONETA"), grupo(LISTO, "TARDE"), grupo(SIN, null)], "grupo");
  expect(porGrupo.map((g) => g.titulo)).toEqual(["CAMIONETA", "TARDE", "Sin grupo"]);

  render(<PlanillaView grupos={porCliente} canEdit={false} req={jest.fn()} onChanged={() => {}} onOpenStore={() => {}} />);
  const fila = screen.getByLabelText("Cliente GENESIS");
  expect(fila).toHaveTextContent("2 tiendas");
  expect(fila).toHaveTextContent("96");
});
