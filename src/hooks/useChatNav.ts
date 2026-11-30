// Lo que el menú del panel necesita del chat interno: si el usuario entra a
// Sistema › Chat interno (el Administrador Total, y quien carga asignaciones) y
// cuántos mensajes tiene sin leer (Operación › Mensajes). Sin token no pide nada.
// API: GET /v2/chat/admin/me y GET /v2/chat/unread.
import { usePolledJson } from "./usePolledJson";

export type ChatNav = { canConfigure: boolean; unread: number };

export function useChatNav(token: string | null | undefined): ChatNav {
  const caps = usePolledJson<boolean>(token ? "/v2/chat/admin/me" : null, 300_000, token,
    (j) => !!(j?.can_configure || j?.can_assign));
  const unread = usePolledJson<number>(token ? "/v2/chat/unread" : null, 30_000, token, (j) => Number(j?.unread_total) || 0);
  return { canConfigure: caps.data === true, unread: unread.data ?? 0 };
}
