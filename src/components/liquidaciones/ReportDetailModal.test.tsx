// Reporte desde la campanita (auditoría 19-nov-2026, PAN-06): revisar pide
// el permiso de aprobar, y un reporte propio lo aprueba otra persona.
import React from "react";
import { render, screen } from "@testing-library/react";
import ReportDetailModal from "./ReportDetailModal";
import { authFetch } from "../../lib/authFetch";

let mockAuth: { permissions: string[]; userId: number } = { permissions: [], userId: 1 };
jest.mock("../../context/AuthContext", () => ({ useAuth: () => mockAuth }));
jest.mock("../../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

const REPORTE = {
  id: 9, lightdata_id: 1001, tracking: "48100000001", store_id: 5, store_name: "STORE", driver_id: null, driver_name: null,
  manual_price: 1500, force_turbo: false, double_price: false, report_type: "PRECIO_MANUAL", observation: null,
  status: "PENDIENTE", requested_by: 7, requested_by_name: "Coord", requested_at: "2026-11-19T10:00:00.000Z",
  reviewed_by_name: null, reviewed_at: null, rejection_reason: null,
};

function montar() {
  mockAuthFetch.mockImplementation(async (path: string) => ({
    ok: true, status: 200, json: async () => (path === "/v1/reports/9" ? { ok: true, report: REPORTE } : { ok: true }),
  }) as any);
  render(<ReportDetailModal open reportId={9} token="tok" onClose={jest.fn()} onResolved={jest.fn()} />);
}

describe("ReportDetailModal — permisos", () => {
  beforeEach(() => mockAuthFetch.mockReset());

  test("sin permiso de aprobar: solo Cerrar", async () => {
    mockAuth = { permissions: ["reportes.ver"], userId: 1 };
    montar();
    await screen.findByText("Coord");
    expect(screen.queryByRole("button", { name: /Aprobar/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Rechazar/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Editar/ })).toBeNull();
  });

  test("con permiso, sobre un reporte ajeno: Editar, Rechazar y Aprobar", async () => {
    mockAuth = { permissions: ["reportes.aprobar"], userId: 1 };
    montar();
    await screen.findByText("Coord");
    expect(screen.getByRole("button", { name: /Aprobar/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Rechazar/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Editar/ })).toBeTruthy();
  });

  test("con permiso, sobre un reporte propio: solo Rechazar", async () => {
    mockAuth = { permissions: ["reportes.aprobar"], userId: 7 };
    montar();
    await screen.findByText("Coord");
    expect(screen.queryByRole("button", { name: /Aprobar/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Editar/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Rechazar/ })).toBeTruthy();
    expect(screen.getByText("Lo aprueba otra persona")).toBeTruthy();
  });
});
