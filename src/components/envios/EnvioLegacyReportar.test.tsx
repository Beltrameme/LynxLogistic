// «Reportar» en el detalle de un envío viejo (auditoría 19-nov-2026, PAN-10):
// depende del permiso de ver reportes, no del perfil.
import React from "react";
import { render, screen } from "@testing-library/react";
import EnvioLegacyDetailModal from "./EnvioLegacyDetailModal";
import { authFetch } from "../../lib/authFetch";

let mockAuth: { permissions: string[]; adminProfile: string | null } = { permissions: [], adminProfile: null };
jest.mock("../../context/AuthContext", () => ({ useAuth: () => mockAuth }));
jest.mock("../../lib/authFetch", () => ({ authFetch: jest.fn() }));
const mockAuthFetch = authFetch as jest.MockedFunction<typeof authFetch>;

function montar() {
  mockAuthFetch.mockImplementation(async (path: string) => {
    let body: any = { ok: true };
    if (path === "/v1/envios-legacy/5") body = { ok: true, envio: { lightdata_id: 5, numero_tracking: "4100", observaciones: "nada" } };
    if (path.startsWith("/v1/reports/lookup/")) body = { ok: true, lightdataId: 5, store: { id: 1, name: "Tienda" }, driver: null };
    return { ok: true, status: 200, json: async () => body } as any;
  });
  render(<EnvioLegacyDetailModal open lightdataId={5} token="tok" onClose={jest.fn()} />);
}

test("con ver reportes y sin perfil: aparece Acciones", async () => {
  mockAuth = { permissions: ["reportes.ver"], adminProfile: null };
  montar();
  expect(await screen.findByText("Acciones")).toBeInTheDocument();
});

test("con perfil Coordinador pero sin el permiso: no aparece", async () => {
  mockAuth = { permissions: [], adminProfile: "COORDINADOR" };
  montar();
  await screen.findByText("nada");
  expect(screen.queryByText("Acciones")).not.toBeInTheDocument();
});
