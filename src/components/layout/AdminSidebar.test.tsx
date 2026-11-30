// El menú del panel se arma con la lista efectiva de permisos que devuelve el
// servidor (GET /v2/auth/capabilities -> permissions): dos niveles, un grupo
// por área, y lo que el usuario no puede usar no aparece. No prueba el
// backend: la autoridad sigue siendo el guard de cada endpoint.
import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import AdminSidebar from "./AdminSidebar";
import { useAuth } from "../../context/AuthContext";

jest.mock("../../context/AuthContext", () => ({
  useAuth: jest.fn(),
}));

// El chat tiene sus propias pruebas; acá alcanza con lo que le pasa al menú.
// (Objeto simple y no jest.fn: react-scripts corre con resetMocks.)
const mockChat = { canConfigure: false, unread: 0 };
jest.mock("../../hooks/useChatNav", () => ({ useChatNav: () => mockChat }));

// react-router-dom v7 no resuelve bajo el jest/react-scripts de este repo
// (falla "Cannot find module" incluso en un test de una sola línea,
// reproducido en forma aislada — preexistente, no relacionado con este
// cambio, no se toca config de build para esto). Mock virtual mínimo: solo
// necesitamos que NavLink renderice sus children, el routing real no
// importa para validar qué ítems del Sidebar se muestran/ocultan.
jest.mock(
  "react-router-dom",
  () => ({
    NavLink: ({ children, style, to }: any) => {
      const resolvedStyle = typeof style === "function" ? style({ isActive: false }) : style;
      return (
        <a href={to} style={resolvedStyle}>
          {children}
        </a>
      );
    },
  }),
  { virtual: true }
);

const mockUseAuth = useAuth as jest.MockedFunction<typeof useAuth>;

function renderSidebar() {
  return render(<AdminSidebar collapsed={false} onToggle={() => {}} />);
}

// useAuth() real devuelve muchos más campos que los que este test necesita
// (token/user/login/etc.) — se completan con valores neutros para que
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
    capabilitiesLoading: false,
    permissions: null,
    adminProfile: null,
    mustChangePassword: false,
    login: () => {},
    logout: () => {},
    ...overrides,
  };
}

const ANY_ADMIN = ["envios.lynxpack"];
const DB = [
  "envios.ver", "envios.editar", "operacion.ver", "choferes.ver_mapa", "performance.ver", "recorridos.ver", "recorridos.gestionar", "colectas.ver", "colectas.gestionar", "colectas.fijas", "turbo.ver", "turbo.despachar", "turbo.configurar",
  "liquidaciones.gestionar", "tiendas.gestionar", "precios.gestionar", "zonas.gestionar", "depositos.gestionar",
  "sistema.monitoreo",
];
const WAREHOUSE = ["deposito.ver", "deposito.recibir", "deposito.baul"];

const withPermissions = (permissions: string[] | null) => mockUseAuth.mockReturnValue(authValue({ permissions }));
const open = (label: string) => fireEvent.click(screen.getByText(label));

describe("AdminSidebar — el menú sale de los permisos", () => {
  test("sin permisos cargados todavía (null) solo queda Inicio", () => {
    withPermissions(null);
    renderSidebar();
    expect(screen.getByText("Inicio")).toBeInTheDocument();
    for (const label of ["Envíos", "Depósito", "Turbo", "Liquidaciones", "Configuración"]) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
  });

  test("un administrador sin capacidades ve lo de cualquier administrador y nada más", () => {
    withPermissions(ANY_ADMIN);
    renderSidebar();
    for (const label of ["Inicio", "Envíos"]) expect(screen.getByText(label)).toBeInTheDocument();
    // Recorridos y Colectas fijas piden db_access desde que se abren por permiso:
    // antes aparecían y, sin la casilla, lo que cargaban daba error.
    for (const label of ["Recorridos", "Colectas", "Operación en vivo", "Depósito", "Turbo", "Liquidaciones", "Configuración"]) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
  });

  test("quien opera el depósito ve Depósito con sus tres pantallas, y no Turbo ni Configuración", () => {
    withPermissions([...ANY_ADMIN, ...WAREHOUSE]);
    renderSidebar();
    open("Depósito");
    expect(screen.getByText("Planta").closest("a")).toHaveAttribute("href", "/admin/deposito/planta");
    expect(screen.getByText("Baúl").closest("a")).toHaveAttribute("href", "/admin/deposito/baul");
    expect(screen.getByText("Estanterías").closest("a")).toHaveAttribute("href", "/admin/deposito/estanterias");
    expect(screen.queryByText("Turbo")).not.toBeInTheDocument();
    expect(screen.queryByText("Configuración")).not.toBeInTheDocument();
  });

  test("con lo que hoy da db_access aparecen Turbo, Operación en vivo y Configuración, sin Usuarios", () => {
    withPermissions([...ANY_ADMIN, ...DB]);
    renderSidebar();
    open("Turbo");
    expect(screen.getByText("Hoy en vivo")).toBeInTheDocument();
    expect(screen.getByText("Despachos")).toBeInTheDocument();
    open("Operación en vivo");
    expect(screen.getByText("Torre de control").closest("a")).toHaveAttribute("href", "/admin/torre-control");
    open("Configuración");
    for (const label of ["Tiendas", "Listas de precios", "Zonas", "Depósitos", "Integraciones"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(screen.queryByText("Usuarios")).not.toBeInTheDocument();
    expect(screen.queryByText("Asistente")).not.toBeInTheDocument();
  });

  test("las rutas no cambiaron: Usuarios, Tiendas y Depósitos apuntan a las de siempre", () => {
    withPermissions(["usuarios.choferes", "tiendas.gestionar", "depositos.gestionar", "turbo.configurar"]);
    renderSidebar();
    open("Configuración");
    expect(screen.getByText("Usuarios").closest("a")).toHaveAttribute("href", "/admin/users");
    expect(screen.getByText("Tiendas").closest("a")).toHaveAttribute("href", "/admin/stores");
    expect(screen.getByText("Depósitos").closest("a")).toHaveAttribute("href", "/admin/sistema/warehouses");
    // La configuración de Turbo vive en Configuración, no al lado de «Hoy en vivo».
    expect(screen.getByText("Turbo").closest("a")).toHaveAttribute("href", "/admin/turbo/config");
  });

  test("un grupo con una sola pantalla visible es un enlace directo, sin submenú", () => {
    withPermissions(["zonas.gestionar", "liquidaciones.ver", "envios.ver"]);
    renderSidebar();
    expect(screen.getByText("Configuración").closest("a")).toHaveAttribute("href", "/admin/sistema/zonas");
    // Liquidaciones tiene tres pantallas con liquidaciones.ver: sigue siendo grupo.
    expect(screen.getByText("Liquidaciones").closest("a")).toBeNull();
    open("Liquidaciones");
    expect(screen.getByText("Resumen")).toBeInTheDocument();
    expect(screen.queryByText("Carga manual")).not.toBeInTheDocument();
  });

  test("los grupos arrancan cerrados y no hay tercer nivel", () => {
    withPermissions([...ANY_ADMIN, ...DB, ...WAREHOUSE]);
    renderSidebar();
    expect(screen.queryByText("Hoy en vivo")).not.toBeInTheDocument();
    open("Colectas");
    for (const label of ["En vivo", "Colectas fijas"]) expect(screen.getByText(label).closest("a")).not.toBeNull();
  });
});

describe("AdminSidebar — logo que despliega el menú (como DriverSidebar)", () => {
  test("el logo contrae y expande el menú", () => {
    withPermissions(null);
    const onToggle = jest.fn();
    const { rerender } = render(<AdminSidebar collapsed={false} onToggle={onToggle} />);
    fireEvent.click(screen.getByRole("button", { name: "Contraer menú" }));
    expect(onToggle).toHaveBeenCalledTimes(1);
    rerender(<AdminSidebar collapsed onToggle={onToggle} />);
    expect(screen.getByRole("button", { name: "Expandir menú" })).toBeInTheDocument();
  });
});

// El chat interno no va por permisos: lo suma el menú con lo que diga el chat.
describe("AdminSidebar — chat interno", () => {
  afterEach(() => { mockChat.canConfigure = false; mockChat.unread = 0; });

  test("Mensajes lo ve cualquier administrador, con los sin leer; Chat interno no", () => {
    mockChat.unread = 3;
    withPermissions([]);
    renderSidebar();
    expect(screen.getByText("Mensajes").closest("a")).toHaveAttribute("href", "/admin/mensajes");
    expect(screen.getByLabelText("3 sin leer")).toBeInTheDocument();
    expect(screen.queryByText("Chat interno")).not.toBeInTheDocument();
    expect(screen.queryByText("Configuración")).not.toBeInTheDocument();
  });

  test("quien configura el chat ve Chat interno aunque no tenga ningún permiso", () => {
    mockChat.canConfigure = true;
    withPermissions([]);
    renderSidebar();
    expect(screen.getByText("Configuración").closest("a")).toHaveAttribute("href", "/admin/sistema/chat");
  });
});
