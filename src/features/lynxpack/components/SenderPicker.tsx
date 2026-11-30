import { useEffect, useMemo, useState } from "react";

import Button from "../../../components/ui/Button";
import { LynxPackField } from "./LynxPackField";
import { LocalityField } from "./LocalityField";
import { fetchSenderOptions, fetchSenderStore } from "../api";
import { Carrier, OrderPerson, SenderOptions, SenderStoreDetail } from "../types";
import { PROVINCIAS } from "../provincias";

// Lo que el formulario de la orden le manda al servidor sobre el remitente.
export type SenderChoice =
  | { storeId: number; sender: OrderPerson }
  | { ownSender: true };

type SenderPickerProps = {
  // El CP desde el que se cotizó: el remitente tiene que estar ahí, porque
  // el precio es para ese origen.
  postalCodeOrigin: string;
  // null mientras falte algún dato obligatorio o el CP no sea el cotizado.
  onChange: (choice: SenderChoice | null) => void;
  // Volver a cotizar desde el CP del remitente, cuando no es el cotizado.
  onRecotizar?: (postalCode: string) => void;
  // El transportista de la orden: con Andreani la localidad se elige de su
  // padrón (el alta manda el origen).
  carrier?: Carrier;
};

const OWN = "own";

const selectStyle: React.CSSProperties = {
  width: "100%",
  padding: "10px 12px",
  borderRadius: 12,
  border: "1px solid var(--border)",
  background: "var(--surface-alt)",
  color: "var(--text-primary)",
  fontSize: 14,
};

const labelStyle: React.CSSProperties = { color: "var(--text-secondary)", fontSize: 13, fontWeight: 600 };
const helpStyle: React.CSSProperties = { margin: 0, color: "var(--text-secondary)", fontSize: 12 };

// Lo que se completa en el formulario. El nombre y el CUIT no: son los de la
// ficha de la tienda (auditoría 31-oct, T8) y el servidor los toma de ahí.
type Fields = {
  phone: string;
  email: string;
  street: string;
  number: string;
  floor: string;
  apartment: string;
  city: string;
  province: string;
  postalCode: string;
};

function fieldsFrom(sender: OrderPerson | undefined, postalCodeOrigin = ""): Fields {
  const a = sender?.address;
  return {
    phone: sender?.phone ?? "",
    email: sender?.email ?? "",
    street: a?.street ?? "",
    number: a?.number ?? "",
    floor: a?.floor ?? "",
    apartment: a?.apartment ?? "",
    city: a?.city ?? "",
    province: a?.province ?? "",
    // El de la tienda, si lo tiene; si no, el cotizado.
    postalCode: a?.postalCode || postalCodeOrigin,
  };
}

function soloDigitos(cp: string | null | undefined) {
  return String(cp ?? "").replace(/\D/g, "");
}

// Quién envía el paquete (Nico, 21-oct). Lynx despacha con su convenio, pero
// el remitente es el cliente: la tienda figura en la etiqueta y es a donde
// vuelve el envío si no se entrega. El remitente propio de la empresa solo
// aparece para un administrador, para lo que Lynx despacha por su cuenta.
export function SenderPicker({ postalCodeOrigin, onChange, onRecotizar, carrier = "correo" }: SenderPickerProps) {
  const [options, setOptions] = useState<SenderOptions | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState("");
  const [fields, setFields] = useState<Fields>(fieldsFrom(undefined));
  // El remitente sugerido de la tienda elegida: se pide de a una (la lista
  // no trae los datos del vendedor).
  const [detalle, setDetalle] = useState<SenderStoreDetail | null>(null);

  useEffect(() => {
    let vivo = true;
    fetchSenderOptions()
      .then((data) => {
        if (!vivo) return;
        setOptions(data);
        // Un vendedor con una sola tienda no tiene nada que elegir.
        if (!data.own && data.stores.length === 1) {
          setSelected(String(data.stores[0].id));
        }
      })
      .catch((err) => vivo && setError(err instanceof Error ? err.message : "No se pudieron leer los remitentes."));
    return () => {
      vivo = false;
    };
  }, []);

  useEffect(() => {
    setDetalle(null);
    setFields(fieldsFrom(undefined));
    if (!selected || selected === OWN) return;
    let vivo = true;
    fetchSenderStore(Number(selected))
      .then((d) => {
        if (!vivo) return;
        setDetalle(d);
        setFields(fieldsFrom(d.sender, postalCodeOrigin));
      })
      .catch((err) => vivo && setError(err instanceof Error ? err.message : "No se pudo leer el remitente de la tienda."));
    return () => {
      vivo = false;
    };
    // El CP cotizado solo sirve de valor inicial: no se vuelve a pedir la
    // tienda cuando cambia (recotizar).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected]);

  const store: SenderStoreDetail | null = useMemo(
    () => (detalle && String(detalle.id) === selected ? detalle : null),
    [detalle, selected]
  );

  const set = (key: keyof Fields) => (value: string) => setFields((f) => ({ ...f, [key]: value }));

  const elegir = (value: string) => {
    setSelected(value);
  };

  useEffect(() => {
    if (selected === OWN) {
      onChange({ ownSender: true });
      return;
    }
    if (!store) {
      onChange(null);
      return;
    }
    const f = fields;
    const completo =
      f.phone.trim() && f.email.trim() &&
      f.street.trim() && f.number.trim() && f.city.trim() && f.province.trim() && f.postalCode.trim();
    // El precio es desde el CP cotizado: si el paquete sale de otro, hay que
    // recotizar antes de crear la orden.
    if (!completo || soloDigitos(f.postalCode) !== soloDigitos(postalCodeOrigin)) {
      onChange(null);
      return;
    }
    onChange({
      storeId: store.id,
      sender: {
        // El nombre y el CUIT los pone el servidor desde la ficha; viajan
        // igual para que el pedido diga lo que muestra la pantalla.
        name: store.sender.name,
        phone: f.phone.trim(),
        email: f.email.trim(),
        ...(store.sender.document ? { document: store.sender.document } : {}),
        address: {
          street: f.street.trim(),
          number: f.number.trim(),
          floor: f.floor.trim() || undefined,
          apartment: f.apartment.trim() || undefined,
          city: f.city.trim(),
          province: f.province.trim(),
          postalCode: f.postalCode.trim(),
        },
      },
    });
  }, [selected, store, fields, postalCodeOrigin, onChange]);

  if (error) {
    return <div style={{ color: "var(--danger)", fontSize: 13, fontWeight: 600 }}>{error}</div>;
  }

  if (!options) {
    return <p style={helpStyle}>Cargando remitentes…</p>;
  }

  const unicaTienda = !options.own && options.stores.length === 1;
  const sinTiendas = !options.own && options.stores.length === 0;
  const cpRemitente = soloDigitos(fields.postalCode);
  const otroCp = Boolean(store && cpRemitente && cpRemitente !== soloDigitos(postalCodeOrigin));
  const own = options.own;

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div>
        <h3 style={{ margin: 0, color: "var(--text-primary)", fontSize: 16 }}>Remitente</h3>
        <p style={{ ...helpStyle, marginTop: 4 }}>
          Quien envía: figura en la etiqueta y es a donde vuelve el paquete si no se entrega.
        </p>
      </div>

      {sinTiendas ? (
        <div style={{ color: "var(--danger)", fontSize: 13, fontWeight: 600 }}>
          Tu usuario no tiene ninguna tienda asociada: pedile a Lynx que te la vincule para poder enviar.
        </div>
      ) : unicaTienda ? (
        <p style={{ margin: 0, color: "var(--text-primary)", fontSize: 14, fontWeight: 600 }}>
          {options.stores[0].name}
        </p>
      ) : (
        <label style={{ display: "grid", gap: 6 }}>
          <span style={labelStyle}>Tienda que envía</span>
          <select value={selected} onChange={(e) => elegir(e.target.value)} style={selectStyle}>
            <option value="">Elegí la tienda</option>
            {options.stores.map((s) => (
              <option key={s.id} value={String(s.id)}>
                {s.name}
              </option>
            ))}
            {own && <option value={OWN}>Lynx: despacho propio</option>}
          </select>
        </label>
      )}

      {selected === OWN && own && (
        <p style={helpStyle}>
          Sale con el remitente de la empresa: <strong>{own.name}</strong>
          {own.address ? ` · ${own.address.street ?? ""} ${own.address.number ?? ""}, ${own.address.city ?? ""} (CP ${own.address.postalCode ?? "-"})` : ""}.
        </p>
      )}

      {store && (
        <>
          {!store.saved && (
            <p style={helpStyle}>
              Primera orden de esta tienda: completá los datos, quedan guardados para la próxima.
              {store.addressHint ? (
                <>
                  {" "}En su ficha figura: <strong>{store.addressHint}</strong>.
                </>
              ) : null}
            </p>
          )}

          <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: 13 }}>
            Firma como <strong style={{ color: "var(--text-primary)" }}>{store.sender.name}</strong>
            {store.sender.document ? ` · ${store.sender.document.type} ${store.sender.document.number}` : ""} — la
            razón social y el CUIT de la ficha de la tienda; si no son correctos, pedile a Lynx que la corrija.
          </p>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 14 }}>
            <LynxPackField label="Teléfono" value={fields.phone} onChange={set("phone")} placeholder="Teléfono de contacto" />
            <LynxPackField label="Email" value={fields.email} onChange={set("email")} placeholder="Mail de la tienda" />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr", gap: 14 }}>
            <LynxPackField label="Calle" value={fields.street} onChange={set("street")} placeholder="Nombre de la calle" />
            <LynxPackField label="Altura" value={fields.number} onChange={set("number")} placeholder="Número" />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 14 }}>
            <LynxPackField label="Piso (opcional)" value={fields.floor} onChange={set("floor")} placeholder="1" />
            <LynxPackField label="Depto (opcional)" value={fields.apartment} onChange={set("apartment")} placeholder="B" />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 14 }}>
            <LocalityField
              label="Localidad"
              carrier={carrier}
              postalCode={fields.postalCode}
              value={fields.city}
              onChange={set("city")}
              placeholder="Localidad de despacho"
            />
            <label style={{ display: "grid", gap: 6 }}>
              <span style={labelStyle}>Provincia</span>
              <select value={fields.province} onChange={(e) => set("province")(e.target.value)} style={selectStyle}>
                <option value="">Elegí una provincia</option>
                {PROVINCIAS.map((provincia) => (
                  <option key={provincia.codigo} value={provincia.nombre}>
                    {provincia.nombre}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <LynxPackField label="CP de origen" value={fields.postalCode} onChange={set("postalCode")} placeholder={postalCodeOrigin} />
          {otroCp ? (
            <div style={{ display: "grid", gap: 8 }}>
              <p style={{ ...helpStyle, color: "var(--warning, #b7791f)", fontWeight: 600 }}>
                El paquete sale del CP {fields.postalCode} y la cotización es desde {postalCodeOrigin}: el precio es de
                otro envío. Hay que cotizar de nuevo desde el CP de la tienda.
              </p>
              {onRecotizar && (
                <Button variant="secondary" onClick={() => onRecotizar(fields.postalCode.trim())}>
                  Recotizar desde CP {fields.postalCode.trim()}
                </Button>
              )}
            </div>
          ) : (
            <p style={helpStyle}>Es el CP cotizado: el precio es desde ahí.</p>
          )}
        </>
      )}
    </div>
  );
}
