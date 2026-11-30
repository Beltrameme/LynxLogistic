// Compuerta de ruta por permiso (lista efectiva de GET /v2/auth/capabilities).
// Es el reemplazo de RequireCapability para las pantallas que ya deciden por
// permiso y no por casilla; pasa con cualquiera de los permisos pedidos. La
// autoridad sigue siendo can() en el servidor: esto solo evita mostrar una
// pantalla que el servidor va a rechazar.
import React from "react";
import { Navigate, Outlet } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";

type RequirePermissionProps = { permission: string | string[] };

export default function RequirePermission({ permission }: RequirePermissionProps) {
  const { permissions, capabilitiesLoading, permissionsError } = useAuth();
  if (capabilitiesLoading) return null;
  // Sin la lista (error o todavía sin respuesta) no se manda al inicio: el
  // aviso con «Reintentar» lo muestra AdminLayout, y al recuperarla se abre la
  // pantalla pedida (antes un enlace directo terminaba en /admin; PAN-12).
  if (permissionsError || permissions === null) return null;
  const wanted = Array.isArray(permission) ? permission : [permission];
  if (!wanted.some((key) => permissions?.includes(key))) return <Navigate to="/admin" replace />;
  return <Outlet />;
}
