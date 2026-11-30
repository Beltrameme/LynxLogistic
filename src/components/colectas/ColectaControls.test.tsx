// Colectas en vivo · chips de los tres controles y declaración desde Web.
import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CierreBadge, ControlChips, RouteControlsSummary, StopDeclaracionPanel } from "./ColectaControls";

describe("chips de controles", () => {
  test("cada control con su estado; pendiente no se muestra como diferencia", () => {
    render(<ControlChips controles={{ declaracion: "CORRECTA", conciliacion: "DIFERENCIA", recepcion: "PENDIENTE", cerrada: false }} />);
    expect(screen.getByTitle("Declaración: Correcta")).toBeInTheDocument();
    expect(screen.getByTitle("Conciliación: Con diferencia")).toBeInTheDocument();
    expect(screen.getByTitle("Recepción: Pendiente")).toBeInTheDocument();
  });

  test("resumen de la colecta: cuántas paradas están correctas en cada control", () => {
    render(<RouteControlsSummary stops={[
      { controles: { declaracion: "CORRECTA", conciliacion: "CORRECTA", recepcion: "PENDIENTE", cerrada: false } },
      { controles: { declaracion: "CORRECTA", conciliacion: "PENDIENTE", recepcion: "PENDIENTE", cerrada: false } },
    ]} />);
    expect(screen.getByTitle("Declaración: 2 de 2 correctas")).toBeInTheDocument();
    expect(screen.getByTitle("Conciliación: 1 de 2 correctas")).toBeInTheDocument();
    expect(screen.getByTitle("Recepción: 0 de 2 correctas")).toBeInTheDocument();
  });
});

describe("cierre de la colecta", () => {
  test("con diferencias justificadas se muestra como tal, nunca como cerrada correcta", () => {
    render(<CierreBadge controles={{ declaracion: "CORRECTA", conciliacion: "DIFERENCIA", recepcion: "CORRECTA", cerrada: false, finalizada: true, cierre: "CERRADA_CON_DIFERENCIAS" }} />);
    expect(screen.getByText("Cerrada con diferencias justificadas")).toBeInTheDocument();
    expect(screen.queryByText("Cerrada")).toBeNull();
  });
  test("abierta no muestra cierre; la colecta resume Cerrada solo si todas sus paradas lo están", () => {
    const { container } = render(<CierreBadge controles={{ declaracion: "CORRECTA", conciliacion: "PENDIENTE", recepcion: "PENDIENTE", cerrada: false, finalizada: false, cierre: "ABIERTA" }} />);
    expect(container.textContent).toBe("");
    render(<RouteControlsSummary stops={[
      { controles: { declaracion: "CORRECTA", conciliacion: "CORRECTA", recepcion: "CORRECTA", cerrada: true, finalizada: true, cierre: "CERRADA" } },
      { controles: { declaracion: "CORRECTA", conciliacion: "DIFERENCIA", recepcion: "CORRECTA", cerrada: false, finalizada: true, cierre: "CERRADA_CON_DIFERENCIAS" } },
    ]} />);
    expect(screen.getByText("Cerrada con diferencias justificadas")).toBeInTheDocument();
  });
});

describe("declaración desde Web", () => {
  test("declarar manda expected_count con lo que se veía (nunca pisa en silencio)", async () => {
    const req = jest.fn(async (path: string, _init?: RequestInit) => (path.endsWith("/declaraciones") ? { history: [] } : { ok: true }));
    const onChanged = jest.fn();
    render(<StopDeclaracionPanel routeId={586} stop={{ stop_id: 1403, declared_count: null, declared_at: null }} canEdit req={req} onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText("Cantidad retirada"), { target: { value: "11" } });
    fireEvent.click(screen.getByRole("button", { name: "Declarar" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const put = req.mock.calls.find((c) => c[1]?.method === "PUT");
    expect(put?.[0]).toBe("/v2/routes/586/stops/1403/declare-count");
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({ count: 11, expected_count: null });
  });

  test("corregir una declaración pasa por el modal guiado: motivo obligatorio y POST /declaracion/corregir con expected_count", async () => {
    const req = jest.fn(async (path: string, _init?: RequestInit) => (path.endsWith("/corregir") ? { pasos: [{}] } : { history: [] }));
    const onChanged = jest.fn();
    render(<StopDeclaracionPanel routeId={586} stop={{ stop_id: 1403, declared_count: 11, declared_at: "2026-11-14T19:26:17Z", declared_source: "MOBILE", reconciliation_status: "PENDIENTE", reception_status: "PENDIENTE" }} canEdit req={req} onChanged={onChanged} />);
    await waitFor(() => expect(req).toHaveBeenCalledWith("/v2/routes/586/stops/1403/declaraciones"));
    expect(screen.getByText(/por el chofer desde Mobile/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Cantidad retirada")).toBeNull(); // ya no se corrige en línea
    fireEvent.click(screen.getByRole("button", { name: "Corregir declaración" }));
    fireEvent.change(await screen.findByLabelText("Cantidad correcta"), { target: { value: "10" } });
    const btn = screen.getByRole("button", { name: "Confirmar corrección" });
    expect(btn).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText(/Motivo de la corrección/), { target: { value: "recuento en depósito" } });
    expect(btn).not.toBeDisabled();
    fireEvent.click(btn);
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const post = req.mock.calls.find((c) => c[1]?.method === "POST");
    expect(post?.[0]).toBe("/v2/routes/586/stops/1403/declaracion/corregir");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({ count: 10, expected_count: 11, motivo: "recuento en depósito", anular_conciliacion: false, reabrir_recepcion: false, reaprobar: false });
  });

  test("corrección de coordinación: se ve lo que había declarado el chofer", () => {
    render(<StopDeclaracionPanel routeId={586} stop={{ stop_id: 1403, declared_count: 250, declared_at: null, declared_source: "WEB", declared_by_name: "Ana Coord", declarado_chofer: 248 }} canEdit={false} req={jest.fn()} onChanged={() => {}} />);
    expect(screen.getByText("el chofer había declarado 248")).toBeInTheDocument();
  });

  test("sin perfil de coordinación solo se ve, no se declara", () => {
    render(<StopDeclaracionPanel routeId={586} stop={{ stop_id: 1403, declared_count: 5, declared_at: null, declared_source: "WEB", declared_by_name: "Ana Coord" }} canEdit={false} req={jest.fn()} onChanged={() => {}} />);
    expect(screen.getByText(/coordinación \(Ana Coord\) desde Web/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Declarar|Corregir/ })).toBeNull();
  });
});
