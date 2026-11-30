import React from "react";
import { render, screen } from "@testing-library/react";
import RequirePermission from "./RequirePermission";
import { useAuth } from "../../context/AuthContext";

jest.mock("../../context/AuthContext", () => ({ useAuth: jest.fn() }));

// Mismo mock virtual del router que RequireCapability.test.tsx (el router
// real no resuelve bajo el jest de este repo).
jest.mock(
  "react-router-dom",
  () => ({
    Navigate: ({ to }: { to: string }) => <div>REDIRECTED:{to}</div>,
    Outlet: () => <div>RUTA PROTEGIDA RENDERIZADA</div>,
  }),
  { virtual: true }
);

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;

function renderWith(permissions: string[] | null, loading = false, wanted: string | string[] = "usuarios.accesos") {
  mockUseAuth.mockReturnValue({ permissions, capabilitiesLoading: loading } as any);
  return render(<RequirePermission permission={wanted} />);
}

describe("RequirePermission", () => {
  test("con el permiso muestra la pantalla", () => {
    renderWith(["envios.ver", "usuarios.accesos"]);
    expect(screen.getByText("RUTA PROTEGIDA RENDERIZADA")).toBeInTheDocument();
  });

  test("sin el permiso vuelve al inicio", () => {
    renderWith(["envios.ver"]);
    expect(screen.getByText("REDIRECTED:/admin")).toBeInTheDocument();
  });

  // Auditoría 19-nov-2026, PAN-12: sin lista no se manda al inicio (se perdía
  // el enlace); el aviso con Reintentar lo pone AdminLayout.
  test("sin lista de permisos (servidor viejo o error) no redirige ni muestra la pantalla", () => {
    const { container } = renderWith(null);
    expect(container).toBeEmptyDOMElement();
  });

  test("con error de permisos tampoco redirige", () => {
    mockUseAuth.mockReturnValue({ permissions: ["envios.ver"], capabilitiesLoading: false, permissionsError: true } as any);
    const { container } = render(<RequirePermission permission="usuarios.accesos" />);
    expect(container).toBeEmptyDOMElement();
  });

  test("mientras carga no muestra ni redirige", () => {
    const { container } = renderWith(null, true);
    expect(container).toBeEmptyDOMElement();
  });

  test("con varios permisos alcanza con uno", () => {
    renderWith(["turbo.ver"], false, ["usuarios.accesos", "turbo.ver"]);
    expect(screen.getByText("RUTA PROTEGIDA RENDERIZADA")).toBeInTheDocument();
  });
});
