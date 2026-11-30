// Colectas en vivo · panel de recepción física: contadores separados, fase,
// atribución en bloque con vista previa y confirmación de finalización.
// Datos con la forma del caso real «Kalydon Prueba» (16/11/2026).
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ControlChips, StopRecepcionPanel } from "./ColectaControls";

const sinAtribuir = Array.from({ length: 200 }, (_, i) => ({ delivery_id: 1000 + i, tracking: `T${1000 + i}`, lynx_code: null, nombre_fantasia: "KALYDON", arrived_at: "2026-11-16T16:55:34Z" }));
const kalydon = (over: Record<string, unknown> = {}) => ({
  route_stop_id: 1525, fecha: "2026-11-16", reception_status: "PENDIENTE", reception_closed_at: null, reception_closed_by: null,
  declarado: 248, conciliado: 248, recibido: 0, diferencias: { vs_declarado: -248, vs_conciliado: -248 }, fase: "SIN_RECEPCION", requiere_observacion: true,
  contadores: { recibidos_tienda_ventana: 250, atribuidos_esta_colecta: 0, atribuidos_otras_colectas: 0, sin_atribuir_total: 250, declarados: 248, conciliados: 248, colectas_tienda_fecha: 1 },
  items: [], sin_atribuir: sinAtribuir, sin_atribuir_total: 250,
  sin_atribuir_page: { limit: 200, offset: 0, returned: 200, total: 250, has_more: true },
  history: [], history_total: 0, ...over,
});
const preview = (over: Record<string, unknown> = {}) => ({
  candidatos: 250, huella: "h250", sin_atribuir_total: 250, excluidos: [], otras_colectas_tienda: [],
  declarado: 248, conciliado: 248, recibido_actual: 0, recibido_resultante: 250, diferencias_resultantes: { vs_declarado: 2, vs_conciliado: 2 },
  bloqueo: null, permitido: true, ...over,
});

describe("recepción: contadores reales", () => {
  test("cinco números rotulados y nunca un «0 de 248» suelto; el total sin atribuir no se corta en 200", async () => {
    const req = jest.fn(async () => ({ reception: kalydon() }));
    render(<StopRecepcionPanel routeId={662} stopId={1525} canClose canCoordinate req={req} onChanged={() => {}} />);
    expect(await screen.findByText("Atribuidos a esta colecta")).toBeInTheDocument();
    expect(screen.getByText(/Recibidos de la tienda \(16\/11/)).toBeInTheDocument();
    expect(screen.getByText("0 atribuidos")).toBeInTheDocument();
    expect(screen.getByText("250 recibidos de la tienda sin atribuir")).toBeInTheDocument();
    expect(screen.getByText(/250 paquete\/s de esta tienda ingresaron/)).toBeInTheDocument();
    expect(screen.getByText("Mostrando 200 de 250")).toBeInTheDocument();
    expect(screen.getByText("Sin recepción")).toBeInTheDocument();
  });

  test("«Mostrar más» pide la página siguiente con offset", async () => {
    const req = jest.fn(async (path: string) => (path.includes("offset=200")
      ? { reception: kalydon({ sin_atribuir: Array.from({ length: 50 }, (_, i) => ({ ...sinAtribuir[0], delivery_id: 2000 + i, tracking: `U${i}` })) }) }
      : { reception: kalydon() }));
    render(<StopRecepcionPanel routeId={662} stopId={1525} canClose canCoordinate req={req} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Mostrar más" }));
    await waitFor(() => expect(req).toHaveBeenCalledWith("/v2/routes/662/stops/1525/recepcion?limit=500&offset=200"));
    expect(await screen.findByText("U49")).toBeInTheDocument();
    expect(screen.queryByText(/Mostrando/)).toBeNull();
  });
});

describe("recepción: atribución en bloque", () => {
  test("seleccionar todos abre la vista previa; confirmar exige motivo y manda esperado y huella", async () => {
    const req = jest.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/atribuir-todos") && !init) return { preview: preview() };
      if (path.endsWith("/atribuir-todos")) return { resultado: { atribuidos: Array(250).fill(0), rechazados: [] } };
      return { reception: kalydon({ sin_atribuir: sinAtribuir.slice(0, 5) }) }; // 5 filas: el total (250) viene aparte
    });
    const onChanged = jest.fn();
    render(<StopRecepcionPanel routeId={662} stopId={1525} canClose canCoordinate req={req} onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole("button", { name: "Seleccionar todos (250)" }));
    const confirm = await screen.findByRole("button", { name: "Confirmar atribución de 250" });
    expect(screen.getByText(/Es la única colecta de la tienda/)).toBeInTheDocument();
    expect(screen.getByText(/\+2 sobrante/, { selector: "p" })).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getAllByPlaceholderText("Motivo (obligatorio)")[0], { target: { value: "recepción sin colecta elegida" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const post = req.mock.calls.find((c) => c[1]?.method === "POST");
    expect(post?.[0]).toBe("/v2/routes/662/stops/1525/recepcion/atribuir-todos");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ esperado: 250, huella: "h250", motivo: "recepción sin colecta elegida" });
    expect(await screen.findByText(/Se atribuyeron 250/)).toBeInTheDocument();
  });

  test("si la lista cambió (409), muestra la vista previa nueva y no confirma nada", async () => {
    const req = jest.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/atribuir-todos") && !init) return { preview: preview() };
      if (path.endsWith("/atribuir-todos")) {
        const e: any = new Error("la lista de paquetes sin atribuir cambió (ahora son 251, se confirmaron 250)");
        e.code = "SIN_ATRIBUIR_CHANGED"; e.body = { preview: preview({ candidatos: 251, huella: "h251" }) };
        throw e;
      }
      return { reception: kalydon({ sin_atribuir: sinAtribuir.slice(0, 5) }) };
    });
    render(<StopRecepcionPanel routeId={662} stopId={1525} canClose canCoordinate req={req} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Seleccionar todos (250)" }));
    await screen.findByRole("button", { name: "Confirmar atribución de 250" });
    fireEvent.change(screen.getAllByPlaceholderText("Motivo (obligatorio)")[0], { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirmar atribución de 250" }));
    expect(await screen.findByRole("button", { name: "Confirmar atribución de 251" })).toBeInTheDocument();
    expect(screen.getByText(/la lista de paquetes sin atribuir cambió/)).toBeInTheDocument();
  });

  test("bloqueada (dos colectas el mismo día): explica el motivo y no ofrece confirmar", async () => {
    const req = jest.fn(async (path: string) => (path.endsWith("/atribuir-todos")
      ? { preview: preview({ permitido: false, bloqueo: { code: "VARIAS_COLECTAS_MISMO_DIA", text: "la tienda tiene 2 colectas este día" } }) }
      : { reception: kalydon() }));
    render(<StopRecepcionPanel routeId={662} stopId={1525} canClose canCoordinate req={req} onChanged={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "Seleccionar todos (250)" }));
    expect(await screen.findByText("la tienda tiene 2 colectas este día")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Confirmar atribución/ })).toBeNull();
  });

  test("el picker ve los números pero no atribuye", async () => {
    const req = jest.fn(async () => ({ reception: kalydon() }));
    render(<StopRecepcionPanel routeId={662} stopId={1525} canClose canCoordinate={false} req={req} onChanged={() => {}} />);
    expect(await screen.findByText("250 recibidos de la tienda sin atribuir")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Seleccionar todos/ })).toBeNull();
  });
});

describe("recepción: confirmación de finalización", () => {
  afterEach(() => jest.restoreAllMocks());

  test("coincide: «Confirmar recepción finalizada» sin observación y con recibido_esperado", async () => {
    jest.spyOn(window, "confirm").mockReturnValue(true);
    const ok = kalydon({ recibido: 248, fase: "COINCIDE_SIN_CERRAR", requiere_observacion: false, diferencias: { vs_declarado: 0, vs_conciliado: 0 }, sin_atribuir: [], sin_atribuir_total: 0 });
    const req = jest.fn(async (_p: string, _i?: RequestInit) => ({ reception: ok }));
    render(<StopRecepcionPanel routeId={662} stopId={1525} canClose canCoordinate={false} req={req} onChanged={() => {}} />);
    expect(await screen.findByText("Coincide: confirmar finalización")).toBeInTheDocument();
    const btn = screen.getByRole("button", { name: "Confirmar recepción finalizada" });
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);
    await waitFor(() => expect(req.mock.calls.some((c) => c[1]?.method === "POST")).toBe(true));
    const post = req.mock.calls.find((c) => c[1]?.method === "POST");
    expect(post?.[0]).toBe("/v2/routes/662/stops/1525/recepcion/cerrar");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ observacion: "", recibido_esperado: 248 });
  });

  test("con diferencia (excede +2) exige observación antes de finalizar", async () => {
    const exc = kalydon({ recibido: 250, fase: "EXCEDE", diferencias: { vs_declarado: 2, vs_conciliado: 2 }, sin_atribuir: [], sin_atribuir_total: 0 });
    render(<StopRecepcionPanel routeId={662} stopId={1525} canClose canCoordinate={false} req={jest.fn(async () => ({ reception: exc }))} onChanged={() => {}} />);
    expect(await screen.findByText("Excede lo declarado +2")).toBeInTheDocument();
    const btn = screen.getByRole("button", { name: "Finalizar con diferencia" });
    expect(btn).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText(/Observación \(obligatoria/), { target: { value: "2 tardíos de LightData" } });
    expect(btn).not.toBeDisabled();
  });
});

test("chip de recepción: pendiente con fase (coincide, falta confirmar) sin pintarse como falla", () => {
  render(<ControlChips controles={{ declaracion: "CORRECTA", conciliacion: "CORRECTA", recepcion: "PENDIENTE", recepcion_fase: "COINCIDE_SIN_CERRAR", cerrada: false }} />);
  expect(screen.getByTitle("Recepción: Pendiente · Coincide: confirmar finalización")).toBeInTheDocument();
});
