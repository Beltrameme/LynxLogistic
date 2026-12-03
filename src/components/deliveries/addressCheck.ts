// Aviso de dirección dudosa en el alta manual (POST /v2/deliveries/geo/check).
// Antes de crear, el formulario pregunta si la dirección tiene algo raro (no
// aparece en el mapa, otro CP, fuera del país, ubicación y CP en zonas
// distintas). Solo avisa: con avisos, el botón pasa a «Crear igual». Si la
// revisión falla por lo que sea, no hay aviso y el alta sigue como siempre.

export type AddressWarning = { code: string; text: string };
export type AddressFields = { direccion: string; codigoPostal: string; localidad: string; provincia: string };

// Identifica la dirección revisada: si cambia cualquiera de los cuatro
// campos, el aviso anterior deja de valer y se vuelve a revisar.
export const addressKey = (f: AddressFields) =>
  [f.direccion, f.codigoPostal, f.localidad, f.provincia].map((x) => x.trim().toLowerCase()).join("|");

type Fetcher = (path: string, init: { method: string; body: string }) => Promise<{ ok: boolean; json: () => Promise<any> }>;

export async function fetchAddressWarnings(fetcher: Fetcher, f: AddressFields): Promise<AddressWarning[]> {
  try {
    const res = await fetcher("/v2/deliveries/geo/check", {
      method: "POST",
      body: JSON.stringify({ direccion: f.direccion.trim(), codigo_postal: f.codigoPostal.trim(), localidad: f.localidad.trim(), provincia: f.provincia.trim() }),
    });
    if (!res.ok) return [];
    const json = await res.json().catch(() => null);
    if (!json || json.ok === false || !Array.isArray(json.warnings)) return [];
    return json.warnings.filter((w: any) => w && typeof w.text === "string").map((w: any) => ({ code: String(w.code ?? ""), text: w.text }));
  } catch {
    // Sin red o el buscador caído: no frena el alta.
    return [];
  }
}
