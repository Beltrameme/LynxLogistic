import React, { useEffect, useMemo, useState } from "react";

const API_BASE = process.env.REACT_APP_BASE_URL || "http://localhost:5000";
const api = (path) => `${API_BASE}${path}`;

const STORAGE_KEY = "price-lists-meta-v1";

const TYPE_PREFIX = {
  seller: "__SELLER__",
  driver: "__DRIVER__",
};

const HARD_CODED_ZONES = [
  "CABA",
  "Vicente López",
  "San Isidro",
  "Morón",
  "3 de Febrero",
  "Hurlingham",
  "Ituzaingó",
  "Quilmes",
  "Berazategui",
  "Lanús",
  "Lomas de Zamora",
  "Avellaneda",
  "Zona Sur",
  "Zona Oeste",
  "Zona Norte",
  "Zona Peligrosa",
];

const RANGE_KEYS = ["caba", "gba1", "gba2", "gba3"];

const emptyCoverage = () => ({
  caba: { mode: "cp", postalCodes: "", zone: "" },
  gba1: { mode: "cp", postalCodes: "", zone: "" },
  gba2: { mode: "cp", postalCodes: "", zone: "" },
  gba3: { mode: "cp", postalCodes: "", zone: "" },
});

const emptyForm = {
  id: null,
  code: "",
  name: "",
  type: "seller",
  priceCABA: "",
  priceGBA1: "",
  priceGBA2: "",
  priceGBA3: "",
  coverage: emptyCoverage(),
};

function getTypeFromName(rawName = "") {
  if (rawName.startsWith(TYPE_PREFIX.driver)) return "driver";
  return "seller";
}

function getCleanName(rawName = "") {
  return rawName
    .replace(TYPE_PREFIX.seller, "")
    .replace(TYPE_PREFIX.driver, "")
    .trim();
}

function buildStoredName(type, name) {
  const prefix = TYPE_PREFIX[type] || TYPE_PREFIX.seller;
  return `${prefix}${name.trim()}`;
}

function sanitizePostalCodes(value = "") {
  let cleaned = value.replace(/[^\d,]/g, "");
  cleaned = cleaned.replace(/,+/g, ",");
  cleaned = cleaned.replace(/^,/, "");
  return cleaned;
}

function isValidPostalCodes(value = "") {
  if (!value.trim()) return false;
  return /^\d+(,\d+)*$/.test(value.trim());
}

function readMetaStorage() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writeMetaStorage(data) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

function buildMetaKey(id, rawName) {
  return id ? `id:${id}` : `name:${rawName}`;
}

function normalizeTariff(row) {
  const detectedType = getTypeFromName(row?.name || "");
  const cleanName = getCleanName(row?.name || "");
  const rawName = row?.name || "";
  const storage = readMetaStorage();
  const metaKey = buildMetaKey(row?.id, rawName);
  const savedMeta = storage[metaKey] || null;

  return {
    id: row?.id ?? null,
    code: row?.id ? `T${row.id}` : "",
    name: cleanName,
    rawName,
    type: detectedType,
    priceCABA: row?.price_caba ?? "",
    priceGBA1: row?.price_gba1 ?? "",
    priceGBA2: row?.price_gba2 ?? "",
    priceGBA3: row?.price_gba3 ?? "",
    coverage: savedMeta?.coverage || emptyCoverage(),
  };
}

function formatMoney(value) {
  if (value === null || value === undefined || value === "") return "—";
  return `$${Number(value).toLocaleString("es-AR")}`;
}

function saveCoverageMeta({ id, rawName, coverage }) {
  const storage = readMetaStorage();
  const key = buildMetaKey(id, rawName);
  storage[key] = { coverage };
  writeMetaStorage(storage);
}

function migrateCoverageMetaByNameToId({ id, rawName }) {
  if (!id || !rawName) return;
  const storage = readMetaStorage();
  const byName = buildMetaKey(null, rawName);
  const byId = buildMetaKey(id, rawName);

  if (storage[byName] && !storage[byId]) {
    storage[byId] = storage[byName];
    delete storage[byName];
    writeMetaStorage(storage);
  }
}

function Modal({ open, title, onClose, children }) {
  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4">
      <div className="w-full max-w-5xl rounded-2xl border border-gray-800 bg-gray-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-gray-800 px-5 py-4">
          <div>
            <h2 className="text-2xl font-semibold text-lime-400">{title}</h2>
            <p className="mt-1 text-sm text-gray-400">
              Definí valores por tramo y cómo querés identificar cada rango.
            </p>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="rounded-md px-2 py-1 text-xl text-gray-400 hover:bg-gray-800 hover:text-white"
          >
            ×
          </button>
        </div>

        <div className="max-h-[75vh] overflow-y-auto bg-gray-900 p-5">
          {children}
        </div>
      </div>
    </div>
  );
}

function Input({ label, error, helper, className = "", ...props }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs text-gray-400">{label}</span>
      <input
        {...props}
        className={`h-11 w-full rounded bg-gray-800 px-4 text-sm text-white border border-gray-700 outline-none focus:ring-2 focus:ring-lime-400 ${className}`}
      />
      {helper ? <p className="mt-1 text-xs text-gray-500">{helper}</p> : null}
      {error ? <p className="mt-1 text-xs text-red-400">{error}</p> : null}
    </label>
  );
}

function Select({ label, children, ...props }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs text-gray-400">{label}</span>
      <select
        {...props}
        className="h-11 w-full rounded bg-gray-800 px-4 text-sm text-white border border-gray-700 outline-none focus:ring-2 focus:ring-lime-400"
      >
        {children}
      </select>
    </label>
  );
}

function Segmented({ value, onChange, options }) {
  return (
    <div className="inline-flex rounded-lg border border-gray-700 bg-gray-800 p-1">
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            className={`rounded-md px-3 py-1.5 text-sm transition ${
              active
                ? "bg-lime-500 text-black font-semibold"
                : "text-gray-300 hover:bg-gray-700"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

function CoverageCell({
  rangeKey,
  coverage,
  onModeChange,
  onPostalChange,
  onZoneChange,
}) {
  const current = coverage[rangeKey];

  return (
    <div className="space-y-2">
      <Segmented
        value={current.mode}
        onChange={(mode) => onModeChange(rangeKey, mode)}
        options={[
          { label: "CP", value: "cp" },
          { label: "Zona", value: "zone" },
        ]}
      />

      {current.mode === "cp" ? (
        <div>
          <input
            type="text"
            value={current.postalCodes}
            onChange={(e) => onPostalChange(rangeKey, e.target.value)}
            placeholder="Ej: 1001,1002,1003"
            className="min-h-[44px] w-full rounded bg-gray-800 px-3 py-2 text-sm text-white border border-gray-700 outline-none focus:ring-2 focus:ring-lime-400"
          />
          <p className="mt-1 text-xs text-gray-500">
            Escribí los códigos postales, solo números separados por coma.
          </p>
          {current.postalCodes && !isValidPostalCodes(current.postalCodes) ? (
            <p className="mt-1 text-xs text-orange-400">
              Formato inválido. Usá solo números separados por coma.
            </p>
          ) : null}
        </div>
      ) : (
        <div>
          <select
            value={current.zone}
            onChange={(e) => onZoneChange(rangeKey, e.target.value)}
            className="h-11 w-full rounded bg-gray-800 px-3 text-sm text-white border border-gray-700 outline-none focus:ring-2 focus:ring-lime-400"
          >
            <option value="">Seleccionar zona</option>
            {HARD_CODED_ZONES.map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
          <p className="mt-1 text-xs text-gray-500">
            Luego esto se conectará con el apartado real de zonas.
          </p>
        </div>
      )}
    </div>
  );
}

export default function PriceLists() {
  const [allItems, setAllItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [activeType, setActiveType] = useState("seller");
  const [searchCode, setSearchCode] = useState("");
  const [searchName, setSearchName] = useState("");

  const [modalOpen, setModalOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [isEditing, setIsEditing] = useState(false);

  const loadTariffs = async () => {
    setLoading(true);
    try {
      const res = await fetch(api("/v2/sellers/tariffs"));
      const json = await res.json().catch(() => ({}));

      if (!res.ok || json?.ok === false) {
        throw new Error(json?.error || "No se pudieron cargar las tarifas");
      }

      const rows = Array.isArray(json?.tariffs) ? json.tariffs : [];
      const normalized = rows.map(normalizeTariff);
      setAllItems(normalized);
      return normalized;
    } catch (error) {
      console.error(error);
      alert(error.message || "Error cargando listas de precios");
      return [];
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadTariffs();
  }, []);

  const visibleItems = useMemo(() => {
    return allItems
      .filter((item) => item.type === activeType)
      .filter((item) =>
        searchCode.trim()
          ? item.code.toLowerCase().includes(searchCode.trim().toLowerCase())
          : true
      )
      .filter((item) =>
        searchName.trim()
          ? item.name.toLowerCase().includes(searchName.trim().toLowerCase())
          : true
      );
  }, [allItems, activeType, searchCode, searchName]);

  const openCreateModal = (type) => {
    setForm({ ...emptyForm, type, coverage: emptyCoverage() });
    setIsEditing(false);
    setModalOpen(true);
  };

  const openEditModal = (item) => {
    setForm({
      id: item.id,
      code: item.code,
      name: item.name,
      type: item.type,
      priceCABA: item.priceCABA,
      priceGBA1: item.priceGBA1,
      priceGBA2: item.priceGBA2,
      priceGBA3: item.priceGBA3,
      coverage: item.coverage || emptyCoverage(),
    });
    setIsEditing(true);
    setModalOpen(true);
  };

  const closeModal = () => {
    if (saving) return;
    setModalOpen(false);
    setForm({ ...emptyForm, coverage: emptyCoverage() });
    setIsEditing(false);
  };

  const setField = (key, value) => {
    setForm((prev) => ({ ...prev, [key]: value }));
  };

  const setCoverageMode = (rangeKey, mode) => {
    setForm((prev) => ({
      ...prev,
      coverage: {
        ...prev.coverage,
        [rangeKey]:
          mode === "cp"
            ? { mode: "cp", postalCodes: "", zone: "" }
            : { mode: "zone", postalCodes: "", zone: "" },
      },
    }));
  };

  const setCoveragePostalCodes = (rangeKey, rawValue) => {
    const sanitized = sanitizePostalCodes(rawValue);

    setForm((prev) => ({
      ...prev,
      coverage: {
        ...prev.coverage,
        [rangeKey]: {
          ...prev.coverage[rangeKey],
          postalCodes: sanitized,
        },
      },
    }));
  };

  const setCoverageZone = (rangeKey, zone) => {
    setForm((prev) => ({
      ...prev,
      coverage: {
        ...prev.coverage,
        [rangeKey]: {
          ...prev.coverage[rangeKey],
          zone,
        },
      },
    }));
  };

  const validateCoverage = () => {
    const labels = {
      caba: "CABA",
      gba1: "GBA 1",
      gba2: "GBA 2",
      gba3: "GBA 3",
    };

    for (const key of RANGE_KEYS) {
      const current = form.coverage[key];

      if (current.mode === "cp") {
        if (!isValidPostalCodes(current.postalCodes)) {
          return `Completá correctamente los CP de ${labels[key]}.`;
        }
      }

      if (current.mode === "zone") {
        if (!current.zone) {
          return `Seleccioná una zona para ${labels[key]}.`;
        }
      }
    }

    return null;
  };

  const validate = () => {
    if (!form.name.trim()) {
      alert("Completá el nombre de la lista.");
      return false;
    }

    const prices = [
      form.priceCABA,
      form.priceGBA1,
      form.priceGBA2,
      form.priceGBA3,
    ];

    for (const p of prices) {
      if (String(p).trim() === "") {
        alert("Completá los 4 valores.");
        return false;
      }
      if (Number.isNaN(Number(p))) {
        alert("Los valores deben ser numéricos.");
        return false;
      }
    }

    const coverageError = validateCoverage();
    if (coverageError) {
      alert(coverageError);
      return false;
    }

    return true;
  };

  const extractCreatedId = (json) => {
    return (
      json?.id ||
      json?.tariff?.id ||
      json?.data?.id ||
      json?.newTariff?.id ||
      null
    );
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!validate()) return;

    setSaving(true);

    try {
      const storedName = buildStoredName(form.type, form.name);

      if (isEditing && form.id) {
        const payload = {
          tariff: {
            name: storedName,
            priceCABA: Number(form.priceCABA),
            PriceGBA1: Number(form.priceGBA1),
            PriceGBA2: Number(form.priceGBA2),
            PriceGBA3: Number(form.priceGBA3),
          },
        };

        const res = await fetch(api(`/v2/sellers/tariffs/${form.id}`), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

        const json = await res.json().catch(() => ({}));

        if (!res.ok || json?.ok === false) {
          throw new Error(json?.error || "No se pudo actualizar la lista");
        }

        saveCoverageMeta({
          id: form.id,
          rawName: storedName,
          coverage: form.coverage,
        });
      } else {
        const payload = {
          name: storedName,
          priceCABA: Number(form.priceCABA),
          PriceGBA1: Number(form.priceGBA1),
          PriceGBA2: Number(form.priceGBA2),
          PriceGBA3: Number(form.priceGBA3),
        };

        const res = await fetch(api("/v2/sellers/tariffs"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });

        const json = await res.json().catch(() => ({}));

        if (!res.ok || json?.ok === false) {
          const message =
            json?.error || json?.message || "No se pudo crear la lista";
          throw new Error(message);
        }

        const createdId = extractCreatedId(json);

        saveCoverageMeta({
          id: createdId,
          rawName: storedName,
          coverage: form.coverage,
        });
      }

      const freshItems = await loadTariffs();
      const matched = freshItems.find((x) => x.rawName === storedName);

      if (matched?.id) {
        migrateCoverageMetaByNameToId({
          id: matched.id,
          rawName: storedName,
        });
      }

      closeModal();
    } catch (error) {
      console.error(error);

      const msg = String(error?.message || "");
      if (msg.includes('invalid input syntax for integer: "tariffs"')) {
        alert(
          'El front está llamando a POST /v2/sellers/tariffs, pero en el backend esa ruta parece estar siendo tomada por una ruta dinámica tipo /v2/sellers/:id. Hay que revisar el orden o definición de rutas para que "tariffs" no se intente parsear como entero.'
        );
      } else {
        alert(msg || "Error guardando la lista");
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (item) => {
    const ok = window.confirm(
      `¿Eliminar la lista "${item.name}" de ${
        item.type === "seller" ? "sellers" : "drivers"
      }?`
    );
    if (!ok) return;

    try {
      const res = await fetch(api(`/v2/sellers/tariffs/${item.id}`), {
        method: "DELETE",
      });

      const json = await res.json().catch(() => ({}));

      if (!res.ok || json?.ok === false) {
        throw new Error(json?.error || "No se pudo eliminar la lista");
      }

      const storage = readMetaStorage();
      delete storage[buildMetaKey(item.id, item.rawName)];
      writeMetaStorage(storage);

      await loadTariffs();
    } catch (error) {
      console.error(error);
      alert(error.message || "Error eliminando la lista");
    }
  };

  const clearFilters = () => {
    setSearchCode("");
    setSearchName("");
  };

  return (
    <div className="min-h-screen bg-gray-950 text-white p-6">
      <div className="rounded-xl bg-gray-900 shadow-2xl">
        <div className="flex flex-wrap items-center gap-4 border-b border-gray-800 px-6 py-5">
          <div>
            <h1 className="text-3xl font-semibold text-lime-400">
              Lista de precios
            </h1>
            <p className="mt-1 text-sm text-gray-400">
              Tarifas separadas para sellers y drivers.
            </p>
          </div>

          <div className="ml-auto flex items-center gap-3">
            <button
              type="button"
              onClick={loadTariffs}
              className="rounded bg-gray-800 px-4 py-2 text-sm text-white hover:bg-gray-700"
            >
              Recargar
            </button>

            <button
              type="button"
              onClick={() => openCreateModal(activeType)}
              className="rounded bg-lime-500 px-4 py-2 text-sm font-semibold text-black hover:brightness-110 transition"
            >
              Nueva lista
            </button>
          </div>
        </div>

        <div className="px-6 pt-5">
          <div className="mb-5 flex gap-3">
            <button
              type="button"
              onClick={() => setActiveType("seller")}
              className={`rounded px-4 py-2 text-sm font-medium transition ${
                activeType === "seller"
                  ? "bg-lime-500 text-black"
                  : "bg-gray-800 text-white hover:bg-gray-700"
              }`}
            >
              Sellers
            </button>

            <button
              type="button"
              onClick={() => setActiveType("driver")}
              className={`rounded px-4 py-2 text-sm font-medium transition ${
                activeType === "driver"
                  ? "bg-lime-500 text-black"
                  : "bg-gray-800 text-white hover:bg-gray-700"
              }`}
            >
              Drivers
            </button>
          </div>
        </div>

        <div className="mx-6 mb-6 rounded-xl bg-gray-900 p-5 border border-gray-800">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-4">
            <Input
              label="Código"
              value={searchCode}
              onChange={(e) => setSearchCode(e.target.value)}
            />

            <Input
              label="Nombre"
              value={searchName}
              onChange={(e) => setSearchName(e.target.value)}
            />

            <div className="flex items-end">
              <button
                type="button"
                className="w-full rounded bg-gray-800 py-2.5 text-sm text-white hover:bg-gray-700"
              >
                Filtrar
              </button>
            </div>

            <div className="flex items-end">
              <button
                type="button"
                onClick={clearFilters}
                className="w-full rounded bg-gray-800 py-2.5 text-sm text-white hover:bg-gray-700"
              >
                Limpiar filtros
              </button>
            </div>
          </div>

          <div className="mt-6 overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="border-b border-gray-800 text-lime-400">
                  <th className="px-4 py-3 text-left font-medium">Código</th>
                  <th className="px-4 py-3 text-left font-medium">Nombre</th>
                  <th className="px-4 py-3 text-center font-medium">CABA</th>
                  <th className="px-4 py-3 text-center font-medium">GBA 1</th>
                  <th className="px-4 py-3 text-center font-medium">GBA 2</th>
                  <th className="px-4 py-3 text-center font-medium">GBA 3</th>
                  <th className="px-4 py-3 text-center font-medium">Tipo</th>
                  <th className="px-4 py-3 text-center font-medium">Acciones</th>
                </tr>
              </thead>

              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan="8" className="px-4 py-10 text-center text-gray-400">
                      Cargando listas...
                    </td>
                  </tr>
                ) : visibleItems.length === 0 ? (
                  <tr>
                    <td colSpan="8" className="px-4 py-10 text-center text-gray-400">
                      No hay listas para este tipo.
                    </td>
                  </tr>
                ) : (
                  visibleItems.map((item) => (
                    <tr key={item.id} className="border-b border-gray-800 bg-gray-900">
                      <td className="px-4 py-4 text-gray-300">{item.code}</td>
                      <td className="px-4 py-4 text-white">{item.name}</td>
                      <td className="px-4 py-4 text-center text-gray-300">
                        {formatMoney(item.priceCABA)}
                      </td>
                      <td className="px-4 py-4 text-center text-gray-300">
                        {formatMoney(item.priceGBA1)}
                      </td>
                      <td className="px-4 py-4 text-center text-gray-300">
                        {formatMoney(item.priceGBA2)}
                      </td>
                      <td className="px-4 py-4 text-center text-gray-300">
                        {formatMoney(item.priceGBA3)}
                      </td>
                      <td className="px-4 py-4 text-center">
                        <span
                          className={`rounded-full px-3 py-1 text-xs font-medium ${
                            item.type === "seller"
                              ? "bg-lime-500 text-black"
                              : "bg-cyan-500 text-black"
                          }`}
                        >
                          {item.type === "seller" ? "Seller" : "Driver"}
                        </span>
                      </td>
                      <td className="px-4 py-4">
                        <div className="flex items-center justify-center gap-2">
                          <button
                            type="button"
                            onClick={() => openEditModal(item)}
                            className="rounded bg-gray-800 px-3 py-1.5 text-xs text-white hover:bg-gray-700"
                          >
                            Editar
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDelete(item)}
                            className="rounded bg-red-600 px-3 py-1.5 text-xs text-white hover:bg-red-500"
                          >
                            Eliminar
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <Modal
        open={modalOpen}
        onClose={closeModal}
        title={isEditing ? "Editar lista de precios" : "Nueva lista de precios"}
      >
        <form onSubmit={handleSubmit}>
          <div className="mb-5 grid grid-cols-1 gap-4 md:grid-cols-4">
            <Input
              label="Código"
              value={form.code}
              disabled
              placeholder="Se genera automáticamente"
            />

            <Input
              label="Nombre"
              value={form.name}
              onChange={(e) => setField("name", e.target.value)}
              placeholder="Ej: Tarifa seller estándar"
            />

            <Select
              label="Tipo"
              value={form.type}
              onChange={(e) => setField("type", e.target.value)}
            >
              <option value="seller">Seller</option>
              <option value="driver">Driver</option>
            </Select>

            <div className="flex items-end">
              <div className="w-full rounded bg-gray-800 px-4 py-3 text-sm text-gray-300 border border-gray-700">
                Temporal: CP y zonas se guardan en este front.
              </div>
            </div>
          </div>

          <div className="overflow-x-auto rounded-xl border border-gray-800 bg-gray-900">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="border-b border-gray-800 text-lime-400">
                  <th className="px-4 py-3 text-left font-medium">Tramo</th>
                  <th className="px-4 py-3 text-left font-medium">CP / Zona</th>
                  <th className="px-4 py-3 text-left font-medium">Valor</th>
                </tr>
              </thead>
              <tbody>
                <tr className="border-b border-gray-800">
                  <td className="px-4 py-4 font-medium text-white">CABA</td>
                  <td className="px-4 py-4">
                    <CoverageCell
                      rangeKey="caba"
                      coverage={form.coverage}
                      onModeChange={setCoverageMode}
                      onPostalChange={setCoveragePostalCodes}
                      onZoneChange={setCoverageZone}
                    />
                  </td>
                  <td className="px-4 py-4">
                    <input
                      type="number"
                      step="0.01"
                      value={form.priceCABA}
                      onChange={(e) => setField("priceCABA", e.target.value)}
                      className="h-11 w-full rounded bg-gray-800 px-3 text-sm text-white border border-gray-700 outline-none focus:ring-2 focus:ring-lime-400"
                      placeholder="0"
                    />
                  </td>
                </tr>

                <tr className="border-b border-gray-800">
                  <td className="px-4 py-4 font-medium text-white">GBA 1</td>
                  <td className="px-4 py-4">
                    <CoverageCell
                      rangeKey="gba1"
                      coverage={form.coverage}
                      onModeChange={setCoverageMode}
                      onPostalChange={setCoveragePostalCodes}
                      onZoneChange={setCoverageZone}
                    />
                  </td>
                  <td className="px-4 py-4">
                    <input
                      type="number"
                      step="0.01"
                      value={form.priceGBA1}
                      onChange={(e) => setField("priceGBA1", e.target.value)}
                      className="h-11 w-full rounded bg-gray-800 px-3 text-sm text-white border border-gray-700 outline-none focus:ring-2 focus:ring-lime-400"
                      placeholder="0"
                    />
                  </td>
                </tr>

                <tr className="border-b border-gray-800">
                  <td className="px-4 py-4 font-medium text-white">GBA 2</td>
                  <td className="px-4 py-4">
                    <CoverageCell
                      rangeKey="gba2"
                      coverage={form.coverage}
                      onModeChange={setCoverageMode}
                      onPostalChange={setCoveragePostalCodes}
                      onZoneChange={setCoverageZone}
                    />
                  </td>
                  <td className="px-4 py-4">
                    <input
                      type="number"
                      step="0.01"
                      value={form.priceGBA2}
                      onChange={(e) => setField("priceGBA2", e.target.value)}
                      className="h-11 w-full rounded bg-gray-800 px-3 text-sm text-white border border-gray-700 outline-none focus:ring-2 focus:ring-lime-400"
                      placeholder="0"
                    />
                  </td>
                </tr>

                <tr>
                  <td className="px-4 py-4 font-medium text-white">GBA 3</td>
                  <td className="px-4 py-4">
                    <CoverageCell
                      rangeKey="gba3"
                      coverage={form.coverage}
                      onModeChange={setCoverageMode}
                      onPostalChange={setCoveragePostalCodes}
                      onZoneChange={setCoverageZone}
                    />
                  </td>
                  <td className="px-4 py-4">
                    <input
                      type="number"
                      step="0.01"
                      value={form.priceGBA3}
                      onChange={(e) => setField("priceGBA3", e.target.value)}
                      className="h-11 w-full rounded bg-gray-800 px-3 text-sm text-white border border-gray-700 outline-none focus:ring-2 focus:ring-lime-400"
                      placeholder="0"
                    />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div className="mt-8 flex items-center justify-end gap-4">
            <button
              type="button"
              onClick={closeModal}
              className="min-w-[180px] rounded bg-gray-800 px-6 py-3 text-sm font-medium text-white hover:bg-gray-700"
            >
              Volver
            </button>

            <button
              type="submit"
              disabled={saving}
              className="min-w-[180px] rounded bg-lime-500 text-black font-semibold px-6 py-3 hover:brightness-110 transition disabled:opacity-60"
            >
              {saving ? "Guardando..." : "Guardar"}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}