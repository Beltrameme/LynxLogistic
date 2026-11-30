// src/pages/Stores.js
import React, { useEffect, useMemo, useState } from "react";
import mlLogo from "../assets/mercadolibre.png";
import tnLogo from "../assets/tiendanube.png";
import shLogo from "../assets/shopify.png";
import wcLogo from "../assets/woocommerce.png";

/* ===== API base ===== */
const API_BASE = process.env.REACT_APP_BASE_URL || "http://localhost:5000";
const api = (p) => `${API_BASE}${p}`;

/* ===== ML OAuth (WEB) ===== */
const MLI_APP_ID = process.env.REACT_APP_MLI_APP_ID || "";
const MLI_REDIRECT_URI = process.env.REACT_APP_MLI_REDIRECT_URI || "";
const MLI_AUTH_BASE = "https://auth.mercadolibre.com.ar/authorization";

function toBase64Json(obj) {
  const json = JSON.stringify(obj);
  return window.btoa(unescape(encodeURIComponent(json)));
}

function buildMeliAuthUrl(stateObj) {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: String(MLI_APP_ID),
    redirect_uri: String(MLI_REDIRECT_URI),
  });

  // ✅ BACKEND ESPERA: state = base64(JSON)
  if (stateObj) {
    const stateB64 = toBase64Json(stateObj);
    params.set("state", stateB64);
  }

  return `${MLI_AUTH_BASE}?${params.toString()}`;
}

const PROVIDERS = [
  { value: "mercadolibre", label: "Mercado Libre" },
  { value: "tiendanube", label: "Tienda Nube" },
  { value: "shopify", label: "Shopify" },
  { value: "woocommerce", label: "WooCommerce" },
  { value: "otros", label: "Otros" },
];

/* ===== Logos ===== */
const LOGO_BY_PROVIDER = {
  mercadolibre: mlLogo,
  tiendanube: tnLogo,
  shopify: shLogo,
  woocommerce: wcLogo,
};

const AccountLogo = ({ provider, className = "h-5 w-auto" }) => {
  const src = LOGO_BY_PROVIDER[String(provider || "").toLowerCase()];
  if (!src) return <span className="text-xs capitalize">{provider}</span>;
  return <img src={src} alt={provider} className={className} />;
};

/* ===== UI ===== */
const IconBtn = ({ title, onClick, children, className = "" }) => (
  <button
    type="button"
    title={title}
    onClick={onClick}
    className={`text-gray-300 hover:text-white text-sm px-2 py-1 rounded-md hover:bg-gray-800/60 ${className}`}
  >
    {children}
  </button>
);

const Modal = ({ title, onClose, children, width = "max-w-3xl" }) => (
  <div className="fixed inset-0 z-[100] flex items-center justify-center">
    <div className="absolute inset-0 bg-black/60" onClick={onClose} />
    <div
      className={`relative w-[95vw] ${width} max-h-[85vh] overflow-hidden rounded-2xl bg-gray-900 border border-gray-700 shadow-xl`}
    >
      <div className="flex items-center justify-between px-4 py-3 border-b border-gray-800">
        <h3 className="text-lg font-semibold text-cyan-400">
          {typeof title === "string" ? title : title}
        </h3>
        <button
          onClick={onClose}
          className="text-gray-300 hover:text-white text-xl leading-none"
          aria-label="Cerrar"
        >
          ×
        </button>
      </div>
      <div className="p-4 overflow-y-auto max-h-[72vh]">{children}</div>
    </div>
  </div>
);

const TabBtn = ({ active, onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    className={`px-4 py-2 rounded-md border text-sm font-semibold ${
      active
        ? "bg-purple-600/90 border-purple-500 text-white"
        : "bg-transparent border-purple-600/60 text-purple-200 hover:bg-purple-600/10"
    }`}
  >
    {children}
  </button>
);

/* ===== Helpers ===== */
const pickStoresArray = (payload) => payload?.stores || payload?.data || payload?.result || [];
const pickSellersArray = (payload) => payload?.sellers || payload?.data || payload?.result || [];

const normalizeStore = (x) => {
  const id = x?.id;
  const name = x?.nombre_fantasia ?? x?.nombreFantasia ?? x?.name ?? x?.store_name;
  const categoria = x?.categoria ?? x?.business_name ?? x?.businessName;

  return {
    id,
    slug: id != null ? String(id) : "—",
    name: name ?? "—",
    business_name: categoria ?? "—",
  };
};

const sellerLabel = (s) => {
  return s?.razonSocial || s?.razon_social || s?.CUIT || `seller_${s?.id}`;
};

const normProvider = (p) => String(p || "").toLowerCase();
const isMeli = (p) => normProvider(p) === "mercadolibre";
const getAccDisplayName = (a) =>
  a?.display_name || a?.displayName || a?.account_identifier || a?.accountIdentifier || "—";
const getAccIdentifier = (a) => a?.account_identifier || a?.accountIdentifier || "—";
const getAccMlUserId = (a) => a?.ml_user_id ?? a?.mlUserId ?? null;
const isMeliLinked = (a) => isMeli(a?.provider) && getAccMlUserId(a) != null;

// Robust fetch helpers (para DELETE y respuestas no-JSON / 204)
async function readJsonSafe(resp) {
  if (!resp) return {};
  if (resp.status === 204) return { ok: true };
  const ct = resp.headers?.get?.("content-type") || "";
  if (ct.includes("application/json")) {
    return resp.json().catch(() => ({}));
  }
  const txt = await resp.text().catch(() => "");
  // Si el backend devuelve texto, lo ponemos en error
  return txt ? { ok: false, error: txt } : {};
}

function bestError(resp, body, fallback = "Error") {
  if (body?.error) return body.error;
  if (body?.message) return body.message;
  if (resp?.status) return `${fallback} (HTTP ${resp.status})`;
  return fallback;
}

/* ===== Página ===== */
export default function Stores() {
  const [stores, setStores] = useState([]);
  const [sellers, setSellers] = useState([]); // [{id, label}]
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [editStore, setEditStore] = useState(null);
  const [viewStore, setViewStore] = useState(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const [stRes, seRes] = await Promise.all([fetch(api("/v2/stores")), fetch(api("/v2/sellers"))]);

      const st = await stRes.json().catch(() => ({}));
      const se = await seRes.json().catch(() => ({}));

      if (!stRes.ok || st?.ok === false) throw new Error(st?.error || "No se pudo cargar Stores");

      setStores((pickStoresArray(st) || []).map(normalizeStore));

      if (!seRes.ok || se?.ok === false) {
        setSellers([]);
      } else {
        const arr = pickSellersArray(se);
        setSellers(
          (arr || [])
            .filter((x) => x?.id != null)
            .map((x) => ({
              id: x.id,
              label: sellerLabel(x),
            }))
        );
      }
    } catch (e) {
      setError(e.message || "Error cargando datos");
    } finally {
      setLoading(false);
    }
  };

  // ✅ Reparación: deleteStore más robusto (maneja 204 / no-JSON y muestra mejor error)
  const deleteStore = async (storeId) => {
    const ok = window.confirm(`¿Eliminar store ID ${storeId}?`);
    if (!ok) return;

    try {
      const r = await fetch(api(`/v2/stores/${storeId}`), { method: "DELETE" });
      const j = await readJsonSafe(r);

      // En algunos backends, 204 viene sin body -> lo consideramos ok
      if (!r.ok || j?.ok === false) throw new Error(bestError(r, j, "No se pudo eliminar el store"));

      await load();
    } catch (e) {
      console.error("deleteStore error:", e);
      alert(e.message || "Error eliminando store");
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="min-h-screen bg-gray-900 text-white p-6">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <h2 className="text-2xl font-bold text-cyan-400">🏬 Stores</h2>
          <span className="hidden md:block text-gray-500">|</span>
          <button
            onClick={() => setCreateOpen(true)}
            className="bg-cyan-600 hover:bg-cyan-500 text-black font-semibold px-4 py-2 rounded-md shadow"
          >
            ✚ Nuevo
          </button>
        </div>
        {error && <span className="text-red-400 text-sm">{error}</span>}
      </div>

      <div className="rounded-xl border border-gray-800 overflow-hidden">
        <div className="grid grid-cols-12 bg-gray-800/60 text-sm py-2 px-3 font-semibold">
          <div className="col-span-2">Código</div>
          <div className="col-span-5">Nombre Fantasía</div>
          <div className="col-span-3">Categoría</div>
          <div className="col-span-2 text-right pr-2">Acciones</div>
        </div>

        {loading ? (
          <div className="p-6 text-center text-gray-400">Cargando…</div>
        ) : stores.length === 0 ? (
          <div className="p-6 text-center text-gray-400">Sin tiendas aún.</div>
        ) : (
          <ul>
            {stores.map((s) => (
              <li
                key={s.id ?? `${s.slug}-${s.name}`}
                className="grid grid-cols-12 items-center py-2 px-3 border-t border-gray-800/60 hover:bg-gray-800/40"
              >
                <div className="col-span-2">
                  <div className="font-mono text-sm">{s.slug}</div>
                </div>
                <div className="col-span-5">{s.name}</div>
                <div className="col-span-3 text-gray-300">{s.business_name || "—"}</div>
                <div className="col-span-2 text-right">
                  <IconBtn title="Ver" onClick={() => setViewStore(s)}>
                    👁
                  </IconBtn>
                  <IconBtn title="Editar" onClick={() => setEditStore(s)}>
                    ✏️
                  </IconBtn>
                  <IconBtn title="Eliminar" onClick={() => deleteStore(s.id)} className="hover:text-red-300">
                    🗑
                  </IconBtn>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {createOpen && (
        <CreateStoreModal
          onClose={() => setCreateOpen(false)}
          onCreated={async () => {
            setCreateOpen(false);
            await load();
          }}
        />
      )}

      {viewStore && <ViewStoreModal store={viewStore} onClose={() => setViewStore(null)} />}

      {editStore && (
        <EditStoreModal
          store={editStore}
          allSellers={sellers}
          onClose={() => setEditStore(null)}
          onChanged={async () => {
            await load();
          }}
        />
      )}
    </div>
  );
}

/* ================== Crear Store ================== */
function CreateStoreModal({ onClose, onCreated }) {
  const [form, setForm] = useState({ name: "", business_name: "" });
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState(null);

  const create = async () => {
    setSubmitting(true);
    setErr(null);
    try {
      const payload = {
        nombreFantasia: form.name?.trim(),
        categoria: form.business_name?.trim() || null,
      };

      const r = await fetch(api("/v2/stores"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.ok) throw new Error(j?.error || "No se pudo crear la tienda");
      onCreated?.();
    } catch (e) {
      setErr(e.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal title="Nueva tienda" onClose={onClose}>
      <div className="grid md:grid-cols-2 gap-4">
        <div>
          <label className="block text-xs text-gray-300 mb-1">Nombre (fantasía) *</label>
          <input
            value={form.name}
            onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            className="w-full bg-gray-900 border border-gray-700 rounded-md px-3 py-2 text-sm"
            placeholder="PENSADO POR BEBES"
          />
        </div>
        <div>
          <label className="block text-xs text-gray-300 mb-1">Categoría</label>
          <input
            value={form.business_name}
            onChange={(e) => setForm((f) => ({ ...f, business_name: e.target.value }))}
            className="w-full bg-gray-900 border border-gray-700 rounded-md px-3 py-2 text-sm"
            placeholder="MODA"
          />
        </div>
      </div>

      <div className="mt-5 flex items-center gap-2">
        <button
          onClick={create}
          disabled={submitting || !form.name.trim()}
          className="bg-lime-500 text-black font-semibold px-5 py-2 rounded-md hover:brightness-110 disabled:opacity-60"
        >
          {submitting ? "Creando..." : "Crear tienda"}
        </button>
        <button onClick={onClose} className="text-gray-300 hover:text-white text-sm">
          Cancelar
        </button>
        {err && <span className="text-red-400 text-sm ml-2">{err}</span>}
      </div>
    </Modal>
  );
}

/* ================== Ver Store (solo lectura) ================== */
function ViewStoreModal({ store, onClose }) {
  return (
    <Modal title={`Ver tienda: ${store.name}`} onClose={onClose} width="max-w-3xl">
      <div className="grid md:grid-cols-3 gap-4 mb-2">
        <div>
          <div className="text-xs text-gray-400">Código (ID)</div>
          <div className="font-mono">{store.id}</div>
        </div>
        <div>
          <div className="text-xs text-gray-400">Nombre</div>
          <div>{store.name}</div>
        </div>
        <div>
          <div className="text-xs text-gray-400">Categoría</div>
          <div className="text-gray-300">{store.business_name || "—"}</div>
        </div>
      </div>

      <div className="mt-4 text-right">
        <button onClick={onClose} className="text-gray-300 hover:text-white text-sm">
          Cerrar
        </button>
      </div>
    </Modal>
  );
}

/* ================== Editar Store (Tabs estilo LightData) ================== */
function EditStoreModal({ store, allSellers, onClose, onChanged }) {
  const [tab, setTab] = useState("CUENTAS");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  // Sellers
  const [sellerSearch, setSellerSearch] = useState("");
  const [addingSellerId, setAddingSellerId] = useState("");
  const [linkedSellers, setLinkedSellers] = useState([]);

  const loadLinkedSellers = async () => {
    try {
      const r = await fetch(api(`/v2/sellers/by-store/${store.id}`));
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j?.ok === false) throw new Error(j?.error || "No se pudieron cargar sellers vinculados");
      setLinkedSellers(j.sellers || []);
    } catch {
      setLinkedSellers([]);
    }
  };

  // Accounts
  const [accounts, setAccounts] = useState([]);
  const [selectedAccount, setSelectedAccount] = useState(null);

  const [addingAcc, setAddingAcc] = useState({
    provider: "mercadolibre",
    accountIdentifier: "",
    displayName: "",
  });

  const loadAccounts = async () => {
    try {
      const r = await fetch(api(`/v2/stores/${store.id}/account`));
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j?.ok === false) throw new Error(j?.error || "No se pudieron cargar cuentas");
      setAccounts(j.accounts || []);
    } catch {
      setAccounts([]);
    }
  };

  useEffect(() => {
    loadAccounts();
    loadLinkedSellers();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store?.id]);

  const filteredSellers = useMemo(() => {
    const q = sellerSearch.trim().toLowerCase();
    if (!q) return allSellers || [];
    return (allSellers || []).filter((s) => String(s.label || "").toLowerCase().includes(q));
  }, [allSellers, sellerSearch]);

  const addSeller = async () => {
    if (!addingSellerId) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch(api(`/v2/sellers/${addingSellerId}/store`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sellerID: Number(addingSellerId),
          storeID: Number(store.id),
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j?.ok === false) throw new Error(j?.error || "No se pudo vincular seller");

      setAddingSellerId("");
      setSellerSearch("");
      await onChanged?.();
      await loadLinkedSellers();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  // ✅ Crear + asociar al store
  const createAndLinkAccount = async () => {
    setBusy(true);
    setErr(null);
    try {
      const provider = normProvider(addingAcc.provider || "mercadolibre");
      const accountIdentifier =
        (addingAcc.accountIdentifier || "").trim() || `pending:${provider}:${Date.now()}`;
      const displayName = (addingAcc.displayName || "").trim() || "Pendiente";

      const r1 = await fetch(api(`/v2/accounts`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider,
          displayName,
          accountIdentifier,
        }),
      });

      const j1 = await r1.json().catch(() => ({}));
      if (!r1.ok || !j1.ok || !j1.accountID) throw new Error(j1?.error || "No se pudo crear la account");

      const accountID = Number(j1.accountID);

      const r2 = await fetch(api(`/v2/stores/${store.id}/account`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accountID, storeID: Number(store.id) }),
      });

      const j2 = await r2.json().catch(() => ({}));
      if (!r2.ok || !j2.ok) throw new Error(j2?.error || "No se pudo vincular la account al store");

      await loadAccounts();
      await onChanged?.();
      setAddingAcc({ provider: "mercadolibre", accountIdentifier: "", displayName: "" });
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  // ✅ NUEVO: eliminar account (intenta desasociar del store y luego borrar account)
  const deleteAccount = async (account) => {
    const ok = window.confirm(
      `¿Eliminar la cuenta ID ${account?.id}?${
        isMeli(account?.provider) ? " (MercadoLibre)" : ""
      }\n\nEsto puede fallar si el backend no permite borrar por FK.`
    );
    if (!ok) return;

    setBusy(true);
    setErr(null);

    const accountID = Number(account?.id);
    const storeID = Number(store?.id);

    try {
      // 1) Intentar desasociar del store (si existe DELETE en ese endpoint)
      // Si tu backend no lo tiene, esto puede dar 404/405; lo ignoramos y seguimos.
      try {
        const rUnlink = await fetch(api(`/v2/stores/${storeID}/account`), {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accountID, storeID }),
        });
        // No forzamos error acá. Solo log.
        if (!rUnlink.ok && ![404, 405].includes(rUnlink.status)) {
          const jUnlink = await readJsonSafe(rUnlink);
          console.warn("unlink account warning:", jUnlink);
        }
      } catch (e) {
        console.warn("unlink account fetch failed (ignored):", e);
      }

      // 2) Borrar account
      const rDel = await fetch(api(`/v2/accounts/${accountID}`), { method: "DELETE" });
      const jDel = await readJsonSafe(rDel);

      if (!rDel.ok || jDel?.ok === false) {
        throw new Error(
          bestError(
            rDel,
            jDel,
            "No se pudo eliminar la account (posible restricción FK: store_has_accounts / mercado_token)"
          )
        );
      }

      // UI refresh
      if (selectedAccount?.id === accountID) setSelectedAccount(null);
      await loadAccounts();
      await onChanged?.();
    } catch (e) {
      console.error("deleteAccount error:", e);
      setErr(e.message || "Error eliminando account");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Editar tienda: ${store.name}`} onClose={onClose} width="max-w-6xl">
      <div className="grid md:grid-cols-3 gap-4 mb-5">
        <div>
          <div className="text-xs text-gray-400">Código (ID)</div>
          <div className="font-mono">{store.id}</div>
        </div>
        <div>
          <div className="text-xs text-gray-400">Nombre</div>
          <div>{store.name}</div>
        </div>
        <div>
          <div className="text-xs text-gray-400">Categoría</div>
          <div className="text-gray-300">{store.business_name || "—"}</div>
        </div>
      </div>

      <div className="flex flex-wrap gap-3 mb-6">
        <TabBtn active={tab === "GENERAL"} onClick={() => setTab("GENERAL")}>
          GENERAL
        </TabBtn>
        <TabBtn active={tab === "CUENTAS"} onClick={() => setTab("CUENTAS")}>
          CUENTAS
        </TabBtn>
        <TabBtn active={tab === "DIRECCIONES"} onClick={() => setTab("DIRECCIONES")}>
          DIRECCIONES
        </TabBtn>
        <TabBtn active={tab === "CONTACTOS"} onClick={() => setTab("CONTACTOS")}>
          CONTACTOS
        </TabBtn>
      </div>

      {tab === "GENERAL" && (
        <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4">
          <div className="text-sm text-gray-300">
            MVP: edición de datos generales del store (nombre/categoría) se implementa cuando corrijas el PUT del backend
            (hoy tu update en store.js está apuntando a seller_data).
          </div>
        </div>
      )}

      {tab === "CUENTAS" && (
        <div className="grid md:grid-cols-2 gap-8">
          {/* Sellers */}
          <section className="rounded-xl border border-gray-800 bg-gray-900/40 p-4">
            <h4 className="font-semibold mb-3">Asignar seller</h4>
            <div className="space-y-2 mb-3">
              {linkedSellers.length === 0 ? (
                <div className="text-sm text-gray-400">Sin sellers vinculados.</div>
              ) : (
                linkedSellers.map((s) => (
                  <div
                    key={s.id}
                    className="flex items-center justify-between bg-gray-800/30 border border-gray-700 rounded-md px-3 py-2"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium">{s.razon_social || `Seller ${s.id}`}</div>
                      <div className="text-xs text-gray-400">Seller ID: {s.id}</div>
                    </div>
                  </div>
                ))
              )}
            </div>

            <input
              value={sellerSearch}
              onChange={(e) => setSellerSearch(e.target.value)}
              placeholder="Buscar seller..."
              className="w-full bg-gray-900 border border-gray-700 rounded-md px-3 py-2 text-sm mb-3"
            />

            <div className="flex gap-2">
              <select
                value={addingSellerId}
                onChange={(e) => setAddingSellerId(e.target.value)}
                className="flex-1 bg-gray-900 border border-gray-700 rounded-md px-3 py-2 text-sm"
              >
                <option value="">Agregar seller...</option>
                {filteredSellers.map((s) => (
                  <option key={s.id} value={String(s.id)}>
                    {s.label} (ID {s.id})
                  </option>
                ))}
              </select>

              <button
                onClick={addSeller}
                disabled={busy || !addingSellerId}
                className="bg-lime-500 text-black font-semibold px-5 py-2 rounded-md disabled:opacity-60"
              >
                Agregar
              </button>
            </div>

            <div className="mt-2 text-xs text-gray-500">
              Nota: este vínculo se guarda en <b>seller_has_stores</b> (FK a seller_data).
            </div>
          </section>

          {/* Accounts */}
          <section className="rounded-xl border border-gray-800 bg-gray-900/40 p-4">
            <h4 className="font-semibold mb-3">Cuentas de e-commerce</h4>

            {accounts.length === 0 ? (
              <div className="text-sm text-gray-400 mb-3">Sin cuentas aún.</div>
            ) : (
              <div className="space-y-2 mb-4">
                {accounts.map((a) => {
                  const linked = isMeliLinked(a);
                  const mlUserId = getAccMlUserId(a);

                  return (
                    <div
                      key={a.id}
                      className="w-full flex items-center gap-3 bg-gray-800/30 border border-gray-700 rounded-xl px-3 py-2 hover:bg-gray-800/60"
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedAccount(a)}
                        className="flex-1 min-w-0 text-left flex items-center gap-3"
                      >
                        <AccountLogo provider={a.provider} />

                        <div className="min-w-0">
                          <div className="text-sm font-medium flex items-center gap-2">
                            {getAccDisplayName(a)}
                            {linked && <span className="text-lime-400 font-semibold">✓</span>}
                          </div>

                          <div className="text-xs text-gray-400 truncate">
                            {isMeli(a.provider) && mlUserId != null ? (
                              <>ML user_id: {mlUserId}</>
                            ) : (
                              <>{getAccIdentifier(a)}</>
                            )}
                          </div>
                        </div>

                        <div className="ml-auto text-xs text-gray-400 font-mono">ID {a.id}</div>
                      </button>

                      {/* ✅ NUEVO: botón eliminar account */}
                      <IconBtn
                        title="Eliminar cuenta"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          deleteAccount(a);
                        }}
                        className="hover:text-red-300"
                      >
                        🗑
                      </IconBtn>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="grid grid-cols-3 gap-2">
              <select
                value={addingAcc.provider}
                onChange={(e) => setAddingAcc((x) => ({ ...x, provider: e.target.value }))}
                className="bg-gray-900 border border-gray-700 rounded-md px-3 py-2 text-sm"
              >
                {PROVIDERS.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>

              <input
                placeholder="Identificador (se llena al vincular)"
                value={addingAcc.accountIdentifier}
                onChange={(e) => setAddingAcc((x) => ({ ...x, accountIdentifier: e.target.value }))}
                className="bg-gray-900 border border-gray-700 rounded-md px-3 py-2 text-sm"
              />

              <input
                placeholder="Nombre visible (opcional)"
                value={addingAcc.displayName}
                onChange={(e) => setAddingAcc((x) => ({ ...x, displayName: e.target.value }))}
                className="bg-gray-900 border border-gray-700 rounded-md px-3 py-2 text-sm"
              />
            </div>

            <div className="mt-2 text-xs text-gray-500">
              Tip: si no cargás identificador, el sistema crea uno <b>pending:provider:timestamp</b>.
            </div>

            <div className="mt-3">
              <button
                onClick={createAndLinkAccount}
                disabled={busy}
                className="bg-lime-500 text-black font-semibold px-5 py-2 rounded-md disabled:opacity-60"
              >
                {busy ? "Procesando..." : "Agregar cuenta"}
              </button>
            </div>
          </section>
        </div>
      )}

      {tab === "DIRECCIONES" && (
        <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4">
          <div className="text-sm text-gray-300">MVP: Dirección(es) del store (pendiente tabla y endpoints).</div>
        </div>
      )}

      {tab === "CONTACTOS" && (
        <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4">
          <div className="text-sm text-gray-300">MVP: Contactos del store (pendiente tabla y endpoints).</div>
        </div>
      )}

      {err && <div className="mt-4 text-sm text-red-400">{err}</div>}

      <div className="mt-6 text-right">
        <button onClick={onClose} className="text-gray-300 hover:text-white text-sm">
          Cerrar
        </button>
      </div>

      {selectedAccount && (
        <AccountDetailModal
          storeId={store.id}
          account={selectedAccount}
          onClose={() => setSelectedAccount(null)}
        />
      )}
    </Modal>
  );
}

/* ================== Modal detalle de account (provider-aware) ================== */
function AccountDetailModal({ storeId, account, onClose }) {
  const provider = normProvider(account.provider);
  const mlUserId = getAccMlUserId(account);

  // “vinculado” por heurística front: ML => ml_user_id != null
  const linked = isMeli(account.provider) ? mlUserId != null : false;

  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [okMsg, setOkMsg] = useState(null);

  const copyLink = async () => {
    setBusy(true);
    setErr(null);
    setOkMsg(null);

    try {
      if (!MLI_APP_ID || !MLI_REDIRECT_URI) {
        throw new Error("Faltan REACT_APP_MLI_APP_ID o REACT_APP_MLI_REDIRECT_URI");
      }

      // ✅ buildMeliAuthUrl recibe OBJETO y lo encodea a base64 internamente
      const stateObj = { accountId: account.id, storeId };
      const url = buildMeliAuthUrl(stateObj);

      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        window.prompt("Copiá el link manualmente:", url);
      }

      setOkMsg("Link copiado.");
    } catch (e) {
      console.error("ML copyLink error:", e);
      setErr(e.message || "Error copiando el link");
    } finally {
      setBusy(false);
    }
  };

  const StatusPill = () =>
    linked ? (
      <span className="text-lime-400 text-sm">✓ Vinculado</span>
    ) : (
      <span className="text-red-400 text-sm">✗ No vinculado</span>
    );

  return (
    <Modal
      title={
        <div className="flex items-center gap-2">
          <AccountLogo provider={provider} />
          <span>Cuenta</span>
          <span className="text-gray-300">— {getAccDisplayName(account)}</span>
          <span className="ml-2">
            <StatusPill />
          </span>
        </div>
      }
      onClose={onClose}
      width="max-w-3xl"
    >
      <div className="grid grid-cols-2 gap-3 mb-4">
        <div className="bg-gray-800/30 border border-gray-700 rounded-xl p-3">
          <div className="text-xs text-gray-400">Provider</div>
          <div className="text-sm">{provider}</div>
        </div>

        <div className="bg-gray-800/30 border border-gray-700 rounded-xl p-3">
          <div className="text-xs text-gray-400">Account ID (interno)</div>
          <div className="text-sm font-mono">{account.id}</div>
        </div>

        <div className="bg-gray-800/30 border border-gray-700 rounded-xl p-3 col-span-2">
          <div className="text-xs text-gray-400">Identificador</div>
          <div className="text-sm font-mono">{getAccIdentifier(account)}</div>
          <div className="text-xs text-gray-500 mt-1">(ML: user_id · TN: shop id/url · Shopify: domain · WC: url)</div>
        </div>

        {provider === "mercadolibre" && (
          <div className="bg-gray-800/30 border border-gray-700 rounded-xl p-3 col-span-2">
            <div className="text-xs text-gray-400">ML user_id</div>
            <div className="text-sm font-mono">{mlUserId != null ? mlUserId : "— (pendiente de vincular)"}</div>
          </div>
        )}
      </div>

      {provider === "mercadolibre" && (
        <div className="rounded-xl border border-gray-800 bg-gray-900/40 p-4">
          <div className="text-sm text-gray-300 mb-3">
            Vinculación MercadoLibre (OAuth). Una vez aceptada, el sistema completa <b>ml_user_id</b>.
          </div>

          <button
            type="button"
            onClick={copyLink}
            disabled={busy}
            className="bg-gray-800 border border-gray-700 hover:bg-gray-750 text-gray-100 px-4 py-2 rounded-md disabled:opacity-60"
            title="Generar link y copiar"
          >
            ✏️ Link vinculación (copiar)
          </button>
        </div>
      )}

      {err && <div className="mt-4 text-sm text-red-400">{err}</div>}
      {okMsg && <div className="mt-4 text-sm text-lime-400">{okMsg}</div>}

      <div className="mt-6 text-right">
        <button onClick={onClose} className="text-gray-300 hover:text-white text-sm">
          Cerrar
        </button>
      </div>
    </Modal>
  );
}
