import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";
import { authFetch } from "../lib/authFetch";

export type UserRole = "ADMIN" | "DRIVER" | "SELLER" | string;

export type AuthUser = {
  id: number | string | null;
  username: string;
  first_name: string;
  last_name: string;
  rol: UserRole;
  // Ver informe "LYNX — Fase 1.2.9": true cuando la contraseña vigente NO
  // cumple la política actual (server/auth/passwordPolicy.js) — heredada de
  // un reset, o de un usuario creado antes de que la política existiera.
  // Lo calcula el backend en el login (server/auth/auth.js), nunca el
  // frontend — no tiene el texto plano de la contraseña para evaluarlo.
  must_change_password?: boolean;
};

type LoginPayload = {
  token: string;
  user: Partial<AuthUser>;
};

// Capacidades de admin_data (ver server/auth/roles.js -> CAPABILITY_PROFILES).
// Solo para decidir qué mostrar en la UI (ej. la sección Liquidaciones) sin
// depender de un intento fallido — la autoridad real de cada acción sigue
// siendo el backend (requireAdminPermit en cada endpoint).
export type AdminProfile = "PICKER" | "COORDINADOR" | "LIQUIDACIONES" | "ADMIN_TOTAL";

export type AdminCapabilities = {
  db_access?: boolean;
  user_access?: boolean;
  warehouse_access?: boolean;
  finance_access?: boolean;
  // Etiqueta de perfil (ver informe "Sprint Operativo") — nunca la fuente
  // de permisos, solo gatea Reportes Operativos y ordena la UI. Puede ser
  // null en un admin legacy/custom sin perfil asignado.
  profile?: AdminProfile | null;
};

type AuthContextValue = {
  token: string | null;
  user: AuthUser | null;
  rol: UserRole | null;
  username: string | null;
  userId: number | string | null;
  firstName: string | null;
  lastName: string | null;
  fullName: string | null;
  displayName: string | null;
  isAuthenticated: boolean;
  capabilities: AdminCapabilities | null;
  capabilitiesLoading: boolean;
  // Lista efectiva de permisos por acción (server/auth/permissions.js). Con
  // ella se arma el menú. null = todavía no llegó o el usuario no es ADMIN.
  permissions: string[] | null;
  // No se pudieron traer los permisos (error del servidor o de red): el panel
  // avisa y ofrece reintentar, en vez de mostrar un menú vacío sin explicación.
  permissionsError?: boolean;
  retryPermissions?: () => void;
  adminProfile: AdminProfile | null;
  mustChangePassword: boolean;
  login: (payload: LoginPayload) => void;
  logout: () => void;
};

const AUTH_TOKEN_KEY = "auth_token";
const AUTH_USER_KEY = "auth_user";

const LEGACY_KEYS = ["user", "username", "rol"];

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

function normalizeUser(user?: Partial<AuthUser> | null): AuthUser | null {
  if (!user) {
    return null;
  }

  return {
    id: user.id ?? null,
    username: user.username ?? "",
    first_name: user.first_name ?? "",
    last_name: user.last_name ?? "",
    rol: user.rol ?? "",
    must_change_password: user.must_change_password === true,
  };
}

function clearAuthStorage() {
  try {
    localStorage.removeItem(AUTH_TOKEN_KEY);
    localStorage.removeItem(AUTH_USER_KEY);

    for (const key of LEGACY_KEYS) {
      localStorage.removeItem(key);
    }
  } catch (error) {
    console.error("No se pudo limpiar la sesión en localStorage", error);
  }
}

function redirectToLogin() {
  if (window.location.pathname !== "/") {
    window.location.replace("/");
  }
}

function readStoredToken(): string | null {
  try {
    return localStorage.getItem(AUTH_TOKEN_KEY);
  } catch (error) {
    console.error("No se pudo leer auth_token desde localStorage", error);
    return null;
  }
}

function readStoredUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem(AUTH_USER_KEY);

    if (!raw) {
      return null;
    }

    const parsed = JSON.parse(raw) as Partial<AuthUser>;
    return normalizeUser(parsed);
  } catch (error) {
    console.error("No se pudo leer auth_user desde localStorage", error);
    return null;
  }
}

function buildFullName(user: AuthUser | null): string | null {
  if (!user) {
    return null;
  }

  const fullName = [user.first_name, user.last_name]
    .map((value) => value?.trim())
    .filter(Boolean)
    .join(" ");

  return fullName || null;
}

type AuthProviderProps = {
  children: React.ReactNode;
};

export function AuthProvider({ children }: AuthProviderProps) {
  const [token, setToken] = useState<string | null>(() => readStoredToken());
  const [user, setUser] = useState<AuthUser | null>(() => readStoredUser());
  const [capabilities, setCapabilities] = useState<AdminCapabilities | null>(null);
  const [permissions, setPermissions] = useState<string[] | null>(null);
  // Distingue "todavía no llegó la respuesta" de "llegó y no tiene el
  // permiso" — sin esto, un admin con finance_access real sería expulsado
  // de /admin/liquidaciones por un guard de ruta durante el instante en que
  // el fetch de capacidades todavía está en vuelo (ver RequireCapability).
  //
  // Arranca en `true` (ver informe "LYNX — Fase 1.2A: Hardening mínimo"):
  // con `false` acá, el PRIMER render (antes de que el useEffect de abajo
  // siquiera se dispare) ya mostraba capabilitiesLoading=false y
  // capabilities=null — exactamente el estado que un guard de ruta lee como
  // "no tiene el permiso", así que en una carga directa de URL (refresh,
  // link compartido, escribir la URL) un admin CON el permiso real era
  // expulsado un instante antes de que el fetch ni empezara. Encontrado con
  // una prueba real (navegación directa a /admin/users con un usuario con
  // user_access=true, terminaba redirigido a /admin).
  const [capabilitiesLoading, setCapabilitiesLoading] = useState(true);
  const [permissionsError, setPermissionsError] = useState(false);
  const [permissionsReload, setPermissionsReload] = useState(0);
  const retryPermissions = useCallback(() => setPermissionsReload((n) => n + 1), []);

  // Se pide una sola vez por sesión (no en cada render/página): solo tiene
  // sentido para ADMIN (admin_data es la tabla de perfil de ese rol) — un
  // SELLER/DRIVER nunca la llama, evita un 403 innecesario.
  useEffect(() => {
    if (!token || !user || user.rol !== "ADMIN") {
      setCapabilities(null);
      setPermissions(null);
      setCapabilitiesLoading(false);
      setPermissionsError(false);
      return;
    }
    let cancelled = false;
    setCapabilitiesLoading(true);
    authFetch("/v2/auth/capabilities", { token })
      .then(async (res) => {
        const payload = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (res.ok && payload?.ok && Array.isArray(payload.permissions)) {
          setCapabilities(payload.capabilities ?? null);
          setPermissions(payload.permissions);
          setPermissionsError(false);
        } else if (res.ok && payload?.ok) {
          // Respuesta sin la lista (servidor viejo o incompleta): es un error,
          // no un panel vacío sin explicación (auditoría 19-nov, PAN-12).
          setCapabilities(payload.capabilities ?? null);
          setPermissions(null);
          setPermissionsError(true);
        } else if (res.status !== 401) {
          // Un 401 lo resuelve el cierre de sesión; cualquier otra falla se avisa.
          setPermissionsError(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCapabilities(null);
          setPermissions(null);
          setPermissionsError(true);
        }
      })
      .finally(() => {
        if (!cancelled) setCapabilitiesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, user, permissionsReload]);

  const login = useCallback((payload: LoginPayload) => {
    const normalizedUser = normalizeUser(payload.user);

    if (!normalizedUser) {
      throw new Error("Login inválido: user ausente");
    }

    localStorage.setItem(AUTH_TOKEN_KEY, payload.token);
    localStorage.setItem(AUTH_USER_KEY, JSON.stringify(normalizedUser));

    setToken(payload.token);
    setUser(normalizedUser);
  }, []);

  const logout = useCallback(() => {
    clearAuthStorage();
    setToken(null);
    setUser(null);
    setCapabilities(null);
    setPermissions(null);
    redirectToLogin();
  }, []);

  const fullName = useMemo(() => buildFullName(user), [user]);
  const displayName = fullName || user?.username || null;

  const value = useMemo<AuthContextValue>(
    () => ({
      token,
      user,
      rol: user?.rol ?? null,
      username: user?.username ?? null,
      userId: user?.id ?? null,
      firstName: user?.first_name ?? null,
      lastName: user?.last_name ?? null,
      fullName,
      displayName,
      isAuthenticated: Boolean(token && user),
      capabilities,
      capabilitiesLoading,
      permissions,
      permissionsError,
      retryPermissions,
      adminProfile: capabilities?.profile ?? null,
      mustChangePassword: user?.must_change_password === true,
      login,
      logout,
    }),
    [token, user, fullName, displayName, capabilities, capabilitiesLoading, permissions, permissionsError, retryPermissions, login, logout]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);

  if (!context) {
    throw new Error("useAuth debe usarse dentro de AuthProvider");
  }

  return context;
}