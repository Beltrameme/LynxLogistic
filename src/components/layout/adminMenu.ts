// Menú del panel de administración, como datos. Dos niveles como máximo: un
// grupo por área de trabajo y sus pantallas. Cada pantalla declara el permiso
// que la muestra (claves de server/auth/permissions.js; una prueba del
// servidor verifica que todas existan). El menú se arma con la lista efectiva
// que devuelve GET /v2/auth/capabilities: lo que el usuario no puede usar no
// aparece, y un grupo que queda vacío tampoco.
//
// Orden: operar arriba, números en el medio, configurar abajo.

export type MenuIcon = string;

export type MenuItem = {
  label: string;
  to: string;
  icon: MenuIcon;
  // Sin `permission`: la ve cualquier administrador. Con una lista, alcanza
  // con tener cualquiera de esos permisos.
  permission?: string | string[];
  // El link solo se marca activo en esa ruta exacta (no en las que cuelgan de ella).
  exact?: boolean;
};

export type MenuGroup = {
  label: string;
  icon: MenuIcon;
  items: MenuItem[];
};

export type MenuSection = {
  label: string;
  groups: MenuGroup[];
};

export const ADMIN_MENU: MenuSection[] = [
  {
    label: "Todos los días",
    groups: [
      {
        label: "Inicio",
        icon: "◫",
        items: [{ label: "Resumen del día", to: "/admin", icon: "◫", exact: true }],
      },
      {
        label: "Envíos",
        icon: "⬚",
        items: [
          { label: "Lista de envíos", to: "/admin/envios", icon: "≣", permission: "envios.ver", exact: true },
          { label: "Carga de envíos", to: "/admin/envios/carga", icon: "▣", permission: "envios.cargar" },
          { label: "Etiquetas", to: "/admin/envios/etiquetas", icon: "▤", permission: "envios.cargar" },
          { label: "Estado de envíos", to: "/admin/envios/estado", icon: "⇢", permission: "envios.estado" },
          { label: "Cotizar LynxPack", to: "/admin/envios/lynxpack", icon: "◈", permission: ["envios.lynxpack", "liquidaciones.ver", "liquidaciones.gestionar"] },
          // Se retira cuando Current reemplace del todo a la lista vieja.
          { label: "Lista legacy", to: "/admin/envios/legacy", icon: "▥", permission: "envios.ver" },
        ],
      },
      {
        label: "Operación en vivo",
        icon: "◐",
        items: [
          { label: "Operación del día", to: "/admin/operacion", icon: "○", permission: "operacion.ver" },
          { label: "Choferes en vivo", to: "/admin/choferes/mapa", icon: "◉", permission: "choferes.ver_mapa" },
          { label: "Torre de control", to: "/admin/torre-control", icon: "torre", permission: "operacion.ver" },
        ],
      },
      {
        label: "Recorridos",
        icon: "↝",
        items: [{ label: "Recorridos del día", to: "/admin/recorridos", icon: "≣", permission: "recorridos.ver", exact: true }],
      },
      {
        label: "Colectas",
        icon: "⛁",
        items: [
          { label: "Colectas", to: "/admin/colectas", icon: "☰", permission: "colectas.ver", exact: true },
          { label: "En vivo", to: "/admin/colectas/en-vivo", icon: "◉", permission: "colectas.ver" },
          { label: "Colectas fijas", to: "/admin/recorridos/fijas", icon: "↻", permission: "colectas.fijas" },
        ],
      },
      {
        label: "Depósito",
        icon: "▦",
        items: [
          { label: "Planta", to: "/admin/deposito/planta", icon: "▣", permission: "deposito.ver" },
          { label: "Baúl", to: "/admin/deposito/baul", icon: "◧", permission: "deposito.baul" },
          { label: "Estanterías", to: "/admin/deposito/estanterias", icon: "▦", permission: "deposito.ver" },
        ],
      },
      {
        label: "Turbo",
        icon: "◆",
        items: [
          { label: "Hoy en vivo", to: "/admin/turbo/hoy", icon: "◉", permission: "turbo.ver" },
          { label: "Despachos", to: "/admin/turbo/despachos", icon: "≣", permission: "turbo.despachar" },
        ],
      },
    ],
  },
  {
    label: "Números",
    groups: [
      {
        label: "Liquidaciones",
        icon: "◭",
        items: [
          { label: "Resumen", to: "/admin/liquidaciones/dashboard", icon: "◫", permission: "liquidaciones.ver" },
          { label: "Tiendas", to: "/admin/liquidaciones/clientes", icon: "▤", permission: "liquidaciones.ver" },
          { label: "Choferes", to: "/admin/liquidaciones/choferes", icon: "▥", permission: "liquidaciones.ver" },
          { label: "Totales", to: "/admin/liquidaciones/totales", icon: "◩", permission: "liquidaciones.gestionar" },
          { label: "Carga manual", to: "/admin/liquidaciones/carga-manual", icon: "▣", permission: "liquidaciones.gestionar" },
        ],
      },
      {
        label: "Reportes",
        icon: "◪",
        items: [
          { label: "Performance", to: "/admin/performance", icon: "◪", permission: "performance.ver" },
          { label: "Reportes operativos", to: "/admin/reportes-operativos", icon: "🗒", permission: "reportes.ver" },
        ],
      },
    ],
  },
  {
    label: "Ajustes",
    groups: [
      {
        label: "Configuración",
        icon: "▤",
        items: [
          { label: "Usuarios", to: "/admin/users", icon: "◌", permission: ["usuarios.choferes", "usuarios.vendedores", "usuarios.administradores"] },
          { label: "Roles", to: "/admin/sistema/roles", icon: "◍", permission: "usuarios.accesos" },
          { label: "Tiendas", to: "/admin/stores", icon: "◎", permission: "tiendas.gestionar" },
          { label: "Listas de precios", to: "/admin/sistema/listas-de-precios", icon: "▥", permission: "precios.gestionar" },
          { label: "Zonas", to: "/admin/sistema/zonas", icon: "◇", permission: "zonas.gestionar" },
          { label: "Depósitos", to: "/admin/sistema/warehouses", icon: "▣", permission: "depositos.gestionar" },
          { label: "Turbo", to: "/admin/turbo/config", icon: "◈", permission: "turbo.configurar" },
          // Monitor del adaptador transitorio LightData -> Current.
          { label: "Integraciones", to: "/admin/sistema/lightdata", icon: "⇄", permission: "sistema.monitoreo" },
          { label: "Sugerencias y errores", to: "/admin/sistema/sugerencias", icon: "✎", permission: "sistema.monitoreo" },
          { label: "Asistente", to: "/admin/sistema/asistente", icon: "✦", permission: "asistente.gestionar" },
        ],
      },
    ],
  },
];

// Lo que ve un usuario con esta lista efectiva de permisos: las pantallas que
// puede usar, sin grupos ni secciones vacías. `permissions` null (todavía no
// llegó la respuesta, o falló) deja solo lo que no pide permiso.
export function visibleMenu(permissions: readonly string[] | null | undefined, menu: MenuSection[] = ADMIN_MENU): MenuSection[] {
  const granted = new Set(permissions ?? []);
  return menu
    .map((section) => ({
      ...section,
      groups: section.groups
        .map((group) => ({
          ...group,
          items: group.items.filter((item) => !item.permission || [item.permission].flat().some((key) => granted.has(key))),
        }))
        .filter((group) => group.items.length > 0),
    }))
    .filter((section) => section.groups.length > 0);
}
