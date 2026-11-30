import { ADMIN_MENU, visibleMenu } from "./adminMenu";

const all = ADMIN_MENU.flatMap((s) => s.groups.flatMap((g) => g.items));
const labels = (permissions: string[] | null) =>
  visibleMenu(permissions).flatMap((s) => s.groups.map((g) => `${g.label}: ${g.items.map((i) => i.label).join(", ")}`));

describe("adminMenu", () => {
  test("dos niveles: diez grupos, cada pantalla con su ruta, sin rutas repetidas", () => {
    expect(ADMIN_MENU.flatMap((s) => s.groups)).toHaveLength(10);
    const routes = all.map((i) => i.to);
    expect(new Set(routes).size).toBe(routes.length);
    for (const item of all) expect(item.to.startsWith("/admin")).toBe(true);
  });

  test("solo Inicio no pide permiso", () => {
    expect(all.filter((i) => !i.permission).map((i) => i.to)).toEqual(["/admin"]);
  });

  test("sin permisos queda solo Inicio; los grupos y secciones vacíos desaparecen", () => {
    expect(labels(null)).toEqual(["Inicio: Resumen del día"]);
    expect(labels([])).toEqual(["Inicio: Resumen del día"]);
    expect(visibleMenu([]).map((s) => s.label)).toEqual(["Todos los días"]);
  });

  test("cada pantalla aparece solo con su permiso", () => {
    expect(labels(["deposito.ver", "deposito.baul"])).toEqual(["Inicio: Resumen del día", "Depósito: Planta, Baúl, Estanterías"]);
    expect(labels(["deposito.baul"])).toEqual(["Inicio: Resumen del día", "Depósito: Baúl"]);
    expect(labels(["liquidaciones.ver"])).toContain("Liquidaciones: Resumen, Tiendas, Choferes");
    expect(labels(["turbo.configurar"])).toContain("Configuración: Turbo");
  });

  test("Usuarios aparece con cualquiera de sus tres permisos; Roles, solo con el de accesos", () => {
    for (const key of ["usuarios.choferes", "usuarios.vendedores", "usuarios.administradores"]) {
      expect(labels([key])).toContain("Configuración: Usuarios");
    }
    expect(labels(["usuarios.accesos"])).toContain("Configuración: Roles");
  });

  test("con todos los permisos se ve el menú entero", () => {
    const every = all.flatMap((i) => (i.permission ? [i.permission].flat() : []));
    expect(visibleMenu(every)).toEqual(ADMIN_MENU);
  });

  test("no modifica la definición original", () => {
    const before = JSON.stringify(ADMIN_MENU);
    visibleMenu(["envios.ver"]);
    expect(JSON.stringify(ADMIN_MENU)).toBe(before);
  });
});
