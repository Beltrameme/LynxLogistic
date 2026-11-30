/* ===== Cutoff comercial de la Account (account_cutoffs) =====
 * External API 2.0 -- modelo Account (aprobado por el usuario,
 * 2026-11-17). Mismo shape que store_cutoffs (weekday, window_seq,
 * cutoff_time, active) -- se reutilizan los tipos y las conversiones de
 * agrupación (Lun-Vie/Sáb/Dom) de ./types y ./scheduleUtils tal cual,
 * SOLO estas dos funciones de API son nuevas (apuntan a
 * /v2/accounts/:id/cutoffs, nunca a /v2/store-cutoffs): la fuente de
 * datos nunca se mezcla con la de Store, aunque el editor visual sí se
 * reutilice.
 */
import { authFetch } from "../../lib/authFetch";
import { StoreCutoff, StoreCutoffPayload } from "./types";

type AccountCutoffsResponse = {
  ok?: boolean;
  error?: string;
  account_id?: number;
  cutoffs?: StoreCutoff[];
};

export async function fetchAccountCutoffs(
  token: string | null,
  accountId: number | string
): Promise<StoreCutoff[]> {
  const response = await authFetch(`/v2/accounts/${accountId}/cutoffs`, { token });
  const json: AccountCutoffsResponse = await response.json().catch(() => ({}));

  if (!response.ok || json?.ok === false) {
    throw new Error(json?.error || "No se pudo cargar el cutoff de la cuenta");
  }

  return json.cutoffs || [];
}

export async function saveAccountCutoffs(
  token: string | null,
  accountId: number | string,
  cutoffs: StoreCutoffPayload[]
): Promise<StoreCutoff[]> {
  const response = await authFetch(`/v2/accounts/${accountId}/cutoffs`, {
    method: "PUT",
    token,
    json: true,
    body: JSON.stringify({ cutoffs }),
  });

  const json: AccountCutoffsResponse = await response.json().catch(() => ({}));

  if (!response.ok || json?.ok === false) {
    throw new Error(json?.error || "No se pudo guardar el cutoff de la cuenta");
  }

  return json.cutoffs || [];
}
