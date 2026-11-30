// Tests de permisos — Bloqueador 2 (ver auditoría de cierre "LYNX Fase
// 1"): Aprobar/Rechazar deben depender de finance_access, no solo de
// isReviewer (perfil) — un LIQUIDACIONES/ADMIN_TOTAL sin finance_access
// tiene que seguir viendo la cola completa de reportes (eso es perfil, no
// cambia), pero sin poder ejecutar la acción desde la UI, igual que el
// backend ya rechaza con 403 en PUT /v1/reports/:id/approve|reject.
import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import ReportesOperativos from "./ReportesOperativos";
import { useAuth } from "../context/AuthContext";
import { authFetch } from "../lib/authFetch";

jest.mock("../context/AuthContext", () => ({
  useAuth: jest.fn(),
}));
jest.mock("../lib/authFetch", () => ({
  authFetch: jest.fn(),
}));

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

// useAuth() real devuelve muchos más campos que los que este test necesita
// (user/userId/login/etc.) — se completan con valores neutros para que
// mockReturnValue tipe contra la firma real de AuthContextValue, sin
// exportar ese tipo desde AuthContext.tsx solo para este test.
function authValue(overrides: Partial<ReturnType<typeof useAuth>>): ReturnType<typeof useAuth> {
  return {
    token: null,
    user: null,
    rol: null,
    username: null,
    userId: null,
    firstName: null,
    lastName: null,
    fullName: null,
    displayName: null,
    isAuthenticated: false,
    capabilities: null,
    capabilitiesLoading: false, permissions: null,
    adminProfile: null,
    mustChangePassword: false,
    login: () => {},
    logout: () => {},
    ...overrides,
  };
}

const SAMPLE_REPORTS = [
  {
    id: 1,
    lightdata_id: 1001,
    tracking: "48100000001",
    store_id: 5,
    store_name: "STORE TEST",
    driver_id: null,
    driver_name: null,
    manual_price: 1500,
    force_turbo: false,
    double_price: false,
    report_type: "PRECIO_MANUAL",
    observation: null,
    status: "PENDIENTE",
    requested_by_name: "Coordinador Test",
    requested_at: "2026-09-25T10:00:00.000Z",
    reviewed_by_name: null,
    reviewed_at: null,
    rejection_reason: null,
  },
];

function mockReportsResponse() {
  mockAuthFetch.mockResolvedValue({
    ok: true,
    json: async () => ({ ok: true, reports: SAMPLE_REPORTS }),
  } as any);
}

describe("ReportesOperativos — finance_access (Bloqueador 2)", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockReportsResponse();
  });

  test("LIQUIDACIONES con finance_access ve Aprobar y Rechazar", async () => {
    mockUseAuth.mockReturnValue(authValue({ token: "tok", permissions: ["reportes.ver", "reportes.ver_todos", "reportes.aprobar"] }));
    render(<ReportesOperativos />);
    await waitFor(() => expect(screen.getByText("48100000001")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Aprobar" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rechazar" })).toBeInTheDocument();
  });

  test("LIQUIDACIONES SIN finance_access sigue viendo la cola completa, pero sin Aprobar/Rechazar", async () => {
    mockUseAuth.mockReturnValue(authValue({ token: "tok", permissions: ["reportes.ver", "reportes.ver_todos"] }));
    render(<ReportesOperativos />);
    await waitFor(() => expect(screen.getByText("48100000001")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Aprobar" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rechazar" })).not.toBeInTheDocument();
  });

  // Auditoría de permisos 19-nov-2026, RUT-07: el propio lo aprueba otra persona.
  test("un reporte propio no muestra Aprobar, pero sí Rechazar", async () => {
    mockAuthFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, reports: [{ ...SAMPLE_REPORTS[0], requested_by: 7 }] }),
    } as any);
    mockUseAuth.mockReturnValue(authValue({ token: "tok", userId: 7, permissions: ["reportes.ver", "reportes.ver_todos", "reportes.aprobar"] }));
    render(<ReportesOperativos />);
    await waitFor(() => expect(screen.getByText("48100000001")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Aprobar" })).not.toBeInTheDocument();
    expect(screen.getByText("Lo aprueba otra persona")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rechazar" })).toBeInTheDocument();
  });

  test("ADMIN_TOTAL con finance_access ve Aprobar y Rechazar", async () => {
    mockUseAuth.mockReturnValue(authValue({ token: "tok", permissions: ["reportes.ver", "reportes.ver_todos", "reportes.aprobar"] }));
    render(<ReportesOperativos />);
    await waitFor(() => expect(screen.getByText("48100000001")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Aprobar" })).toBeInTheDocument();
  });

  test("COORDINADOR (no reviewer) nunca ve Aprobar/Rechazar, independientemente de finance_access", async () => {
    mockUseAuth.mockReturnValue(authValue({ token: "tok", permissions: ["reportes.ver", "reportes.aprobar"] }));
    render(<ReportesOperativos />);
    await waitFor(() => expect(screen.getByText("48100000001")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Aprobar" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rechazar" })).not.toBeInTheDocument();
  });
});
