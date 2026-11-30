import React, { useMemo, useState } from "react";
import { NavLink } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import { useChatNav } from "../../hooks/useChatNav";
import { visibleMenu, MenuGroup, MenuIcon, MenuItem, MenuSection } from "./adminMenu";

// El chat interno no va por permisos (adminMenu): Mensajes lo ve todo
// administrador y qué charlas aparecen lo decide el servidor; «Chat interno»
// (permisos, vencimiento y archivo) sale de los grupos del chat
// (GET /v2/chat/admin/me). El menú los suma acá.
const CHAT_INBOX: MenuGroup = { label: "Mensajes", icon: "✉", items: [{ label: "Mensajes", to: "/admin/mensajes", icon: "✉" }] };
const CHAT_CONFIG: MenuItem = { label: "Chat interno", to: "/admin/sistema/chat", icon: "☷" };

export function withChat(sections: MenuSection[], canConfigure: boolean): MenuSection[] {
  const out = sections.map((s) => ({ ...s, groups: s.groups.map((g) => ({ ...g, items: [...g.items] })) }));
  if (out.length === 0) out.push({ label: "Todos los días", groups: [] });
  // Mensajes va después de Operación en vivo; si no está, después de Inicio.
  const first = out[0].groups;
  const at = Math.max(first.findIndex((g) => g.label === "Operación en vivo"), first.findIndex((g) => g.label === "Inicio"));
  first.splice(at + 1, 0, CHAT_INBOX);
  if (canConfigure) {
    const config = out.flatMap((s) => s.groups).find((g) => g.label === "Configuración");
    if (config) config.items.push(CHAT_CONFIG);
    else out.push({ label: "Ajustes", groups: [{ label: "Configuración", icon: "▤", items: [CHAT_CONFIG] }] });
  }
  return out;
}

type AdminSidebarProps = {
  collapsed: boolean;
  onToggle: () => void;
};

// Torre de control: cabina vidriada sobre el fuste, en trazo para que tome
// el color del ítem (activo, hover, tema).
const ControlTowerIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ display: "block", margin: "0 auto" }}>
    <path d="M12 1.5v2.5" />
    <rect x="5.5" y="4" width="13" height="2.2" rx="0.6" fill="currentColor" stroke="none" />
    <path d="M6.5 6.2h11l-1.6 5.3H8.1z" />
    <path d="M10.4 6.6v4.5M13.6 6.6v4.5" strokeWidth="1.3" />
    <path d="M10 11.5 9.2 20.5M14 11.5l.8 9" />
    <path d="M5 21h14" />
  </svg>
);

// Los íconos del menú son texto, salvo los que necesitan un dibujo propio.
const ICONS: Record<string, React.ReactNode> = { torre: ControlTowerIcon };
const renderIcon = (icon: MenuIcon): React.ReactNode => ICONS[icon] ?? icon;

const sidebarStyle = (collapsed: boolean): React.CSSProperties => ({
  width: collapsed ? "92px" : "272px",
  minWidth: collapsed ? "92px" : "272px",
  height: "100vh",
  position: "sticky",
  top: 0,
  borderRight: "1px solid var(--border)",
  background: "var(--surface)",
  backdropFilter: "var(--glass)",
  WebkitBackdropFilter: "var(--glass)",
  boxShadow: "var(--shadow)",
  display: "flex",
  flexDirection: "column",
  transition: "width var(--transition-base), min-width var(--transition-base)",
  zIndex: 30,
  overflow: "hidden",
});

const topSectionStyle: React.CSSProperties = {
  padding: "18px 16px 10px 16px",
  flexShrink: 0,
};

const brandRowStyle = (collapsed: boolean): React.CSSProperties => ({
  display: "flex",
  alignItems: "center",
  justifyContent: collapsed ? "center" : "flex-start",
  gap: "14px",
  minHeight: "52px",
});

// El logo es también el botón que despliega y contrae el menú, igual que en
// DriverSidebar: al pasar el mouse, el ícono de Lynx se desvanece y aparece
// la flecha. El ícono va como máscara para tomar el color del tema.
const logoBoxStyle: React.CSSProperties = {
  width: "44px",
  height: "44px",
  borderRadius: "16px",
  position: "relative",
  padding: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  background: "var(--surface-alt)",
  border: "1px solid var(--border)",
  color: "var(--text-primary)",
  flexShrink: 0,
  overflow: "hidden",
  cursor: "pointer",
};

const logoImageStyle: React.CSSProperties = {
  width: "28px",
  height: "28px",
  display: "block",
  backgroundColor: "var(--text-primary)",
  WebkitMaskImage: "url('/adaptive-icon.png')",
  maskImage: "url('/adaptive-icon.png')",
  WebkitMaskSize: "contain",
  maskSize: "contain",
  WebkitMaskRepeat: "no-repeat",
  maskRepeat: "no-repeat",
  WebkitMaskPosition: "center",
  maskPosition: "center",
};

const logoLayerStyle = (visible: boolean): React.CSSProperties => ({
  position: "absolute",
  inset: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  opacity: visible ? 1 : 0,
  transform: visible ? "scale(1)" : "scale(0.82)",
  transition: "opacity 160ms ease, transform 160ms ease",
  pointerEvents: "none",
});

const toggleArrowStyle: React.CSSProperties = {
  fontSize: "25px",
  fontWeight: 700,
  lineHeight: 1,
  color: "var(--text-primary)",
};

const brandMetaStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  minWidth: 0,
};

const brandEyebrowStyle: React.CSSProperties = {
  fontSize: "10px",
  textTransform: "uppercase",
  letterSpacing: "0.12em",
  color: "var(--text-secondary)",
};

const brandNameStyle: React.CSSProperties = {
  fontSize: "17px",
  fontWeight: 700,
  color: "var(--text-primary)",
};

const navScrollStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: "auto",
  overflowX: "hidden",
  paddingBottom: "10px",
};

const navStyle: React.CSSProperties = {
  padding: "8px 10px 0 10px",
  display: "flex",
  flexDirection: "column",
  gap: "6px",
};

const bottomSectionStyle: React.CSSProperties = {
  padding: "12px 10px 16px 10px",
  flexShrink: 0,
};

const footerCardStyle = (collapsed: boolean): React.CSSProperties => ({
  border: "1px solid var(--border)",
  borderRadius: "16px",
  background: "rgba(255,255,255,0.03)",
  padding: collapsed ? "10px" : "12px",
  textAlign: collapsed ? "center" : "left",
});

const getItemBaseStyle = ({
  active,
  collapsed,
}: {
  active: boolean;
  collapsed: boolean;
}): React.CSSProperties => ({
  position: "relative",
  display: "flex",
  alignItems: "center",
  justifyContent: collapsed ? "center" : "space-between",
  gap: "10px",
  minHeight: "46px",
  padding: collapsed ? "0" : "0 14px",
  borderRadius: "18px",
  textDecoration: "none",
  color: active ? "var(--text-primary)" : "var(--text-secondary)",
  background: active ? "rgba(198,165,106,0.10)" : "transparent",
  border: active ? "1px solid var(--border)" : "1px solid transparent",
  transition: "all var(--transition-base)",
  fontWeight: active ? 700 : 600,
  fontSize: "14px",
});

const iconWrapStyle: React.CSSProperties = {
  width: "20px",
  textAlign: "center",
  fontSize: "15px",
  flexShrink: 0,
};

const labelStyle: React.CSSProperties = {
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

const leftRowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "10px",
  minWidth: 0,
};

const childListStyle = (depth: number): React.CSSProperties => ({
  display: "flex",
  flexDirection: "column",
  gap: "4px",
  paddingTop: "5px",
  paddingLeft: `${10 + (depth - 1) * 8}px`,
});

const getChildStyle = (active: boolean, depth: number): React.CSSProperties => ({
  display: "flex",
  alignItems: "center",
  gap: "9px",
  minHeight: "36px",
  borderRadius: "14px",
  padding: `0 12px 0 ${12 + (depth - 1) * 10}px`,
  textDecoration: "none",
  color: active ? "var(--text-primary)" : "var(--text-secondary)",
  background: active ? "rgba(198,165,106,0.08)" : "transparent",
  border: active ? "1px solid var(--border)" : "1px solid transparent",
  transition: "all var(--transition-base)",
  fontSize: "13px",
  fontWeight: active ? 700 : 500,
});

// La ruta actual cae en esta pantalla (o en una que cuelga de ella).
const matchesPath = (item: MenuItem, currentPath: string): boolean =>
  item.exact ? currentPath === item.to : currentPath === item.to || currentPath.startsWith(`${item.to}/`);

const sectionLabelStyle: React.CSSProperties = {
  padding: "14px 14px 4px",
  fontSize: "10.5px",
  letterSpacing: "0.1em",
  textTransform: "uppercase",
  color: "var(--text-secondary)",
  opacity: 0.75,
  whiteSpace: "nowrap",
};

// Contador de mensajes sin leer del chat.
const countStyle: React.CSSProperties = {
  minWidth: "20px", height: "20px", borderRadius: "999px", padding: "0 6px", boxSizing: "border-box",
  background: "var(--primary, #4f8cff)", color: "#fff", fontSize: "11px", fontWeight: 700,
  display: "inline-flex", alignItems: "center", justifyContent: "center", marginLeft: "auto",
};

const Count = ({ n, collapsed }: { n: number; collapsed: boolean }) =>
  n > 0 ? (
    <span style={collapsed ? { ...countStyle, position: "absolute", top: "4px", right: "8px", marginLeft: 0 } : countStyle} aria-label={`${n} sin leer`}>
      {n > 99 ? "99+" : n}
    </span>
  ) : null;

type SidebarLinkProps = {
  badge?: number;
  item: MenuItem;
  // Texto a mostrar: el del grupo cuando el grupo se reduce a un enlace directo.
  label: string;
  icon: MenuIcon;
  depth: number;
  collapsed: boolean;
};

const SidebarLink = ({ item, label, icon, depth, collapsed, badge = 0 }: SidebarLinkProps) => (
  <NavLink
    to={item.to}
    end={item.exact === true}
    style={({ isActive }) =>
      depth === 0 ? getItemBaseStyle({ active: isActive, collapsed }) : getChildStyle(isActive, depth)
    }
    title={collapsed || label !== item.label ? item.label : undefined}
  >
    <div style={leftRowStyle}>
      <span style={iconWrapStyle}>{renderIcon(icon)}</span>
      {!collapsed && <span style={labelStyle}>{label}</span>}
    </div>
    <Count n={badge} collapsed={collapsed} />
  </NavLink>
);

type SidebarGroupProps = {
  unread: number;
  group: MenuGroup;
  collapsed: boolean;
  currentPath: string;
  open: boolean;
  onToggle: () => void;
};

// Un grupo con una sola pantalla visible se muestra como enlace directo; con
// más de una, como grupo colapsable de un solo nivel.
const SidebarGroup = ({ group, collapsed, currentPath, open, onToggle, unread }: SidebarGroupProps) => {
  const badgeOf = (item: MenuItem) => (item.to === CHAT_INBOX.items[0].to ? unread : 0);
  if (group.items.length === 1) {
    return <SidebarLink item={group.items[0]} label={group.label} icon={group.icon} depth={0} collapsed={collapsed} badge={badgeOf(group.items[0])} />;
  }
  const groupActive = group.items.some((item) => matchesPath(item, currentPath));

  return (
    <div>
      <button
        type="button"
        onClick={() => !collapsed && onToggle()}
        aria-expanded={open}
        style={{
          ...getItemBaseStyle({ active: groupActive, collapsed }),
          width: "100%",
          cursor: "pointer",
        }}
        title={collapsed ? group.label : undefined}
      >
        <div style={leftRowStyle}>
          <span style={iconWrapStyle}>{renderIcon(group.icon)}</span>
          {!collapsed && <span style={labelStyle}>{group.label}</span>}
        </div>

        {!collapsed && (
          <span style={{ color: "var(--text-secondary)", fontSize: "12px" }}>
            {open ? "▾" : "▸"}
          </span>
        )}
      </button>

      {!collapsed && open && (
        <div style={childListStyle(1)}>
          {group.items.map((item) => (
            <SidebarLink key={item.to} item={item} label={item.label} icon={item.icon} depth={1} collapsed={collapsed} badge={badgeOf(item)} />
          ))}
        </div>
      )}
    </div>
  );
};

const AdminSidebar = ({ collapsed, onToggle }: AdminSidebarProps) => {
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [brandHovered, setBrandHovered] = useState(false);
  const { token, permissions } = useAuth();
  const chat = useChatNav(token);

  // El menú sale de la lista efectiva de permisos que calcula el servidor
  // (GET /v2/auth/capabilities): acá no se decide nada, solo se oculta lo que
  // el backend igual rechazaría. La autoridad sigue siendo cada endpoint.
  const sections = useMemo(() => withChat(visibleMenu(permissions), chat.canConfigure), [permissions, chat.canConfigure]);
  const currentPath =
    typeof window !== "undefined" ? window.location.pathname : "";

  // Un grupo arranca abierto si la pantalla actual es una de las suyas; después
  // manda lo que el usuario abra o cierre.
  const isOpen = (group: MenuGroup): boolean =>
    openGroups[group.label] ?? group.items.some((item) => matchesPath(item, currentPath));

  const toggleGroup = (group: MenuGroup) => {
    const next = !isOpen(group);
    setOpenGroups((prev) => ({ ...prev, [group.label]: next }));
  };

  return (
    <aside style={sidebarStyle(collapsed)}>
      <div style={topSectionStyle}>
        <div style={brandRowStyle(collapsed)}>
          <button
            type="button"
            style={logoBoxStyle}
            onClick={onToggle}
            onMouseEnter={() => setBrandHovered(true)}
            onMouseLeave={() => setBrandHovered(false)}
            onFocus={() => setBrandHovered(true)}
            onBlur={() => setBrandHovered(false)}
            title={collapsed ? "Expandir menú" : "Contraer menú"}
            aria-label={collapsed ? "Expandir menú" : "Contraer menú"}
          >
            <span style={logoLayerStyle(!brandHovered)} aria-hidden="true">
              <span style={logoImageStyle} />
            </span>
            <span style={logoLayerStyle(brandHovered)} aria-hidden="true">
              <span style={toggleArrowStyle}>{collapsed ? "›" : "‹"}</span>
            </span>
          </button>

          {!collapsed && (
            <div style={brandMetaStyle}>
              <span style={brandEyebrowStyle}>Plataforma logística</span>
              <span style={brandNameStyle}>Lynx</span>
            </div>
          )}
        </div>
      </div>

      <div style={navScrollStyle}>
        <nav style={navStyle}>
          {sections.map((section) => (
            <React.Fragment key={section.label}>
              {!collapsed && <div style={sectionLabelStyle}>{section.label}</div>}
              {section.groups.map((group) => (
                <SidebarGroup
                  key={group.label}
                  group={group}
                  unread={chat.unread}
                  collapsed={collapsed}
                  currentPath={currentPath}
                  open={isOpen(group)}
                  onToggle={() => toggleGroup(group)}
                />
              ))}
            </React.Fragment>
          ))}
        </nav>
      </div>

      <div style={bottomSectionStyle}>
        <div style={footerCardStyle(collapsed)}>
          {!collapsed ? (
            <>
              <div
                style={{
                  fontSize: "12px",
                  color: "var(--text-secondary)",
                  marginBottom: "6px",
                }}
              >
                Entorno
              </div>
              <div
                style={{
                  fontSize: "14px",
                  fontWeight: 700,
                  color: "var(--text-primary)",
                }}
              >
                Panel administrativo
              </div>
            </>
          ) : (
            <span style={{ color: "var(--text-secondary)", fontSize: "12px" }}>
              ●
            </span>
          )}
        </div>
      </div>
    </aside>
  );
};

export default AdminSidebar;