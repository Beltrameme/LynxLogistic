import { useMemo, useState, useEffect } from "react";
import jsPDF from "jspdf";
import autoTable from "jspdf-autotable";


/** -------------------- CONFIG -------------------- **/
const BONUS_BEFORE_21 = 500; // < 21:00
const BONUS_21_TO_22 = 200;  // 21:00 - 21:59
// 22:00 - 22:59 => 0
// >= 23:00 => castigo por día de colecta (anula bonus del día)

const VEHICLE_COMMISSION = {
  moto: 0.30,
  auto: 0.25,
  utilitario: 0.20,
  furgon: 0.10,
};

const VEHICLE_LABEL = {
  moto: "Moto",
  auto: "Auto",
  utilitario: "Utilitario",
  furgon: "Furgón",
};

const ACCEPTED_DOC_TYPES = ["image/png", "image/jpeg", "image/webp", "application/pdf"];
const MAX_LOCAL_FILE_MB = 8; // para evitar localStorage enorme (maqueta)

const COLECTA_BASE_PAY = 10000;
const COLECTA_EARLY_BONUS = 5000;
const COLECTA_EARLY_LIMIT_HOUR = 15; // antes de las 15:00

/** -------------------- FILE HELPERS -------------------- **/
const formatBytes = (bytes) => {
  const b = Number(bytes || 0);
  if (!b) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
};

const isImageMime = (mime) => typeof mime === "string" && mime.startsWith("image/");

const fileToDataUrl = (file) =>
  new Promise((resolve, reject) => {
    try {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("Error leyendo archivo"));
      reader.readAsDataURL(file);
    } catch (e) {
      reject(e);
    }
  });

/** -------------------- DATE HELPERS -------------------- **/
const toISODate = (value) => {
  if (!value) return "";
  const s = String(value).trim();
  if (!s) return "";

  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);

  const m = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})/);
  if (m) {
    const dd = m[1].padStart(2, "0");
    const mm = m[2].padStart(2, "0");
    const yyyy = m[3];
    return `${yyyy}-${mm}-${dd}`;
  }

  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) {
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  return "";
};

const parseDate = (value) => {
  if (!value) return null;
  const s = String(value).trim();
  if (!s) return null;

  let d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d;

  if (/^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}/.test(s)) {
    d = new Date(s.replace(" ", "T"));
    if (!Number.isNaN(d.getTime())) return d;
  }

  return null;
};

const withinRange = (iso, from, to) => {
  if (!iso) return false;
  if (from && iso < from) return false;
  if (to && iso > to) return false;
  return true;
};

const isDelivered = (estado) => {
  const s = String(estado || "").toLowerCase();
  return s.includes("entreg");
};

const formatMoney = (n) => {
  const num = Number(n || 0);
  return num.toFixed(2);
};

const timeToMinutes = (hhmm) => {
  if (!hhmm) return null;
  const m = String(hhmm).match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  return hh * 60 + mm;
};

const minutesToHHMM = (mins) => {
  if (mins == null) return "";
  const hh = Math.floor(mins / 60);
  const mm = mins % 60;
  return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
};

const nowISODate = () => {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
};

const nowHHMM = () => {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
};

/** -------------------- QR (mock) -------------------- **/
const makeMockQRToken = ({ driver, colectaId, dateISO }) => {
  const payload = {
    v: 1,
    driver,
    colectaId,
    dateISO,
    // En producción esto sería un token firmado y con expiración.
    nonce: Math.random().toString(36).slice(2),
    issuedAt: new Date().toISOString(),
    expiresInMin: 30,
  };
  return JSON.stringify(payload);
};

/** -------------------- MAIN COMPONENT -------------------- **/
const Driver = () => {
  const username = localStorage.getItem("username") || "driver_demo";

  const [activeTab, setActiveTab] = useState("shipments"); // shipments | profile

  /** -------------------- ENVIOS -------------------- **/
  const [rawData, setRawData] = useState([]);
  const [commission, setCommission] = useState(0);

  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");

  const [showExportOptions, setShowExportOptions] = useState(false);

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [selectedRow, setSelectedRow] = useState(null);

  /** -------------------- PERFIL (mock localStorage) -------------------- **/
  const profileStorageKey = `driver_profile_${username}`;
  const [profile, setProfile] = useState({
    photoDataUrl: "",
    fullName: "",
    dni: "",
    birthDate: "",
    phone: "",
    emergencyPhone: "",

    vehicleType: "auto",
    vehicleBrand: "",
    vehicleModel: "",
    plate: "",

    licenseNumber: "",
    licenseExpiry: "",
    cedulaVerdeExpiry: "",
    insuranceCompany: "",
    insurancePolicy: "",
    insuranceExpiry: "",

    monotributo: false,
    afipAltaDate: "",
    cuit: "",
    category: "",

    docs: {
      licencia: null,
      cedulaVerde: null,
      seguro: null,
      dniFrente: null,
      dniDorso: null,
      constanciaMonotributo: null,
    },
  });

  /** -------------------- COLECTA (maqueta hardcode) -------------------- **/
  const colectaStorageKey = `driver_colecta_${username}`;
  const [doesPickupToday, setDoesPickupToday] = useState(true); // toggle "Hago colecta hoy"
  const [isPickupModalOpen, setIsPickupModalOpen] = useState(false);
  const [isQRModalOpen, setIsQRModalOpen] = useState(false);

  // Mock: colecta asignada hoy
  const [colecta, setColecta] = useState({
    assigned: true,
    colectaId: "C-2025-000189",
    dateISO: nowISODate(),
    deposit: {
      name: "Depósito Villa Luro",
      address: "Bermúdez 172, Villa Luro",
      arrivalTarget: "15:00",
      earlyBonusRule: `+${COLECTA_EARLY_BONUS} si llega antes de las 15:00`,
    },
    pay: {
      base: COLECTA_BASE_PAY,
      earlyBonus: COLECTA_EARLY_BONUS,
    },
    coordinator: {
      // rol futuro
      name: "Coordinación (rol)",
      note: "Escanea QR al llegar al depósito para validar horario.",
    },
    route: {
      plannedStart: "11:30",
      notes: "Orden sugerido. Priorizar puntos con corte temprano. Avisar incidencias desde la app.",
    },
    // puntos hardcodeados (simulan lo que luego viene de DB)
    stops: [
      {
        stopId: "S-01",
        nombre_fantasia: "MASSIRUBRO",
        address: "Av. Rivadavia 1234, CABA",
        cutoff: "12:30",
        contact: "Depósito / Recepción",
        phone: "11 5555-1111",
        notes: "Tocar timbre. Retirar en mostrador.",
        status: "pendiente", // pendiente | colectado | incidencia
        collectedAt: "",
      },
      {
        stopId: "S-02",
        nombre_fantasia: "DOMANI DECO",
        address: "Bacacay 987, Flores",
        cutoff: "13:15",
        contact: "Martina",
        phone: "11 5555-2222",
        notes: "Retiro por portón lateral. Confirmar bultos.",
        status: "pendiente",
        collectedAt: "",
      },
      {
        stopId: "S-03",
        nombre_fantasia: "KOMASA",
        address: "San Martín 456, Ramos Mejía",
        cutoff: "14:00",
        contact: "Juan",
        phone: "11 5555-3333",
        notes: "Pedir paquetes ya cerrados. Evitar esperar.",
        status: "pendiente",
        collectedAt: "",
      },
      {
        stopId: "S-04",
        nombre_fantasia: "BAUSSANT",
        address: "Ruta 3 KM 18, San Justo",
        cutoff: "14:45",
        contact: "Laura",
        phone: "11 5555-4444",
        notes: "Seguridad en ingreso. Llevar DNI.",
        status: "pendiente",
        collectedAt: "",
      },
    ],

    // Check-in depósito (lo que validaría el coordinador)
    arrival: {
      checkedIn: false,
      timeHHMM: "",
      coordinatorName: "",
      device: "",
      notes: "",
    },

    // Para demo: penalidades/incidencias
    incidents: [
      // { atISO: "...", type: "seller_closed"|"traffic"|"missing_packages"|..., detail: "..." }
    ],
  });

  const [qrToken, setQrToken] = useState("");

  /** -------------------- INIT LOAD -------------------- **/
  useEffect(() => {
    // Perfil
    try {
      const saved = localStorage.getItem(profileStorageKey);
      if (saved) {
        const parsed = JSON.parse(saved);
        setProfile((prev) => ({ ...prev, ...parsed }));
      }
    } catch (e) {
      console.error("Error leyendo perfil local:", e);
    }

    // Colecta + toggle
    try {
      const savedPickup = localStorage.getItem(colectaStorageKey);
      if (savedPickup) {
        const parsed = JSON.parse(savedPickup);
        if (parsed?.colecta) setColecta((prev) => ({ ...prev, ...parsed.colecta }));
        if (typeof parsed?.doesPickupToday === "boolean") setDoesPickupToday(parsed.doesPickupToday);
      }
    } catch (e) {
      console.error("Error leyendo colecta local:", e);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profileStorageKey, colectaStorageKey]);

  useEffect(() => {
    try {
      localStorage.setItem(profileStorageKey, JSON.stringify(profile));
    } catch (e) {
      console.error("Error guardando perfil local:", e);
    }
  }, [profile, profileStorageKey]);

  useEffect(() => {
    try {
      localStorage.setItem(colectaStorageKey, JSON.stringify({ colecta, doesPickupToday }));
    } catch (e) {
      console.error("Error guardando colecta local:", e);
    }
  }, [colecta, doesPickupToday, colectaStorageKey]);

  useEffect(() => {
    const pct = VEHICLE_COMMISSION[profile.vehicleType] ?? 0;
    setCommission(pct);
  }, [profile.vehicleType]);

  /** -------------------- QUICK RANGE -------------------- **/
  const setQuickRange = (mode) => {
    const isoToday = nowISODate();

    if (mode === "today") {
      setDateFrom(isoToday);
      setDateTo(isoToday);
      return;
    }
    if (mode === "week") {
      const d = new Date();
      d.setDate(d.getDate() - 6);
      const yyyy2 = d.getFullYear();
      const mm2 = String(d.getMonth() + 1).padStart(2, "0");
      const dd2 = String(d.getDate()).padStart(2, "0");
      setDateFrom(`${yyyy2}-${mm2}-${dd2}`);
      setDateTo(isoToday);
    }
  };

  /** -------------------- REQUEST ENVIOS -------------------- **/
  const dataRequest = async (e) => {
    if (e?.preventDefault) e.preventDefault();
    try {
      const res = await fetch(`${process.env.REACT_APP_BASE_URL}/v1/data/driver/me`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username }),
      });

      const payload = await res.json();
      if (!res.ok) throw new Error(payload.error || "Error");

      const rows = payload.result || [];
      setRawData(rows);

      if (!dateFrom && !dateTo) setQuickRange("today");

      const allMissingFechaEstado = rows.length && rows.every((r) => !r.fecha_estado);
      if (allMissingFechaEstado) {
        alert("⚠️ No estás recibiendo fecha_estado desde /driver/me. Sin eso no se puede calcular bonus/castigo.");
      } else {
        alert("✅ MOSTRANDO ENVIOS");
      }

      setActiveTab("shipments");
    } catch (err) {
      console.error(err);
      alert("❌ ERROR TRAYENDO DATOS");
    }
  };

  /** -------------------- BONUS + PENALIDAD (envíos) -------------------- **/
  const enrichedData = useMemo(() => {
    const base = rawData.map((r) => {
      const precio = Number(r.precio_chofer || 0);
      const neto = precio * (1 - (commission || 0));

      const colectaDay = toISODate(r.fecha_colecta);
      const delivered = isDelivered(r.estado);

      let hour = null;
      const d = parseDate(r.fecha_estado);
      if (d) hour = d.getHours();
      else if (r.fecha_estado) {
        const m = String(r.fecha_estado).match(/(\d{1,2}):(\d{2})/);
        if (m) hour = parseInt(m[1], 10);
      }

      let bonusCandidate = 0;
      if (delivered && hour != null) {
        if (hour < 21) bonusCandidate = BONUS_BEFORE_21;
        else if (hour >= 21 && hour < 22) bonusCandidate = BONUS_21_TO_22;
        else if (hour >= 22 && hour < 23) bonusCandidate = 0;
        else bonusCandidate = 0;
      }

      const lateAfter23 = delivered && hour != null && hour >= 23;

      return {
        ...r,
        _neto_envio: neto,
        _bonus_candidate: bonusCandidate,
        _colecta_day: colectaDay,
        _late_after_23: lateAfter23,
      };
    });

    const colectaDayIsPenalized = new Map();
    for (const r of base) {
      if (!r._colecta_day) continue;
      if (r._late_after_23) colectaDayIsPenalized.set(r._colecta_day, true);
    }

    return base.map((r) => {
      const penalized = r._colecta_day && colectaDayIsPenalized.get(r._colecta_day);
      return {
        ...r,
        BONUS: penalized ? 0 : Number(r._bonus_candidate || 0),
        _penalized_day: !!penalized,
      };
    });
  }, [rawData, commission]);

  const filteredData = useMemo(() => {
    if (!dateFrom && !dateTo) return enrichedData;
    return enrichedData.filter((row) => withinRange(toISODate(row.fecha_colecta), dateFrom, dateTo));
  }, [enrichedData, dateFrom, dateTo]);

  const shipmentsSummary = useMemo(() => {
    const totalEnvios = filteredData.length;
    const netoTotal = filteredData.reduce((acc, r) => acc + Number(r._neto_envio || 0), 0);
    const bonusTotal = filteredData.reduce((acc, r) => acc + Number(r.BONUS || 0), 0);
    const totalACobrar = netoTotal + bonusTotal;
    return { totalEnvios, netoTotal, bonusTotal, totalACobrar };
  }, [filteredData]);

  const cards = useMemo(() => {
    return filteredData.map((r, idx) => {
      const direccion = r.direccion || "-";
      const estado = r.estado || "-";
      const nombre = r.nombre_fantasia || "-";
      const neto = Number(r._neto_envio || 0);
      const bonus = Number(r.BONUS || 0);
      return {
        key: r.numero_tracking ? `${r.numero_tracking}-${idx}` : `row-${idx}`,
        row: r,
        direccion,
        estado,
        nombre,
        neto,
        bonus,
      };
    });
  }, [filteredData]);

  /** -------------------- COLECTA CALCULATIONS -------------------- **/
  const pickupIsAvailable = colecta.assigned === true;

  const pickupProgress = useMemo(() => {
    const total = colecta.stops.length;
    const done = colecta.stops.filter((s) => s.status === "colectado").length;
    const hasIncidents = colecta.stops.some((s) => s.status === "incidencia") || (colecta.incidents?.length || 0) > 0;
    const pct = total ? Math.round((done / total) * 100) : 0;
    return { total, done, pct, hasIncidents };
  }, [colecta.stops, colecta.incidents]);

  const pickupArrival = colecta.arrival;

  const pickupEarlyBonusEligible = useMemo(() => {
    if (!pickupArrival.checkedIn) return false;
    const mins = timeToMinutes(pickupArrival.timeHHMM);
    if (mins == null) return false;
    const limit = COLECTA_EARLY_LIMIT_HOUR * 60; // 15:00
    return mins < limit;
  }, [pickupArrival]);

  const pickupPaySummary = useMemo(() => {
    // Reglas de pago:
    // - Si no hace colecta hoy => 0
    // - Si hace colecta hoy pero no hay colecta asignada => 0 (o advertencia)
    // - Si hace colecta hoy y hay asignación => base 10.000
    // - Bonus llegada antes 15:00 solo si check-in validado
    const doesPickup = !!doesPickupToday;
    const assigned = !!colecta.assigned;

    const base = doesPickup && assigned ? colecta.pay.base : 0;
    const earlyBonus = doesPickup && assigned && pickupEarlyBonusEligible ? colecta.pay.earlyBonus : 0;

    return {
      base,
      earlyBonus,
      total: base + earlyBonus,
      status: !doesPickup
        ? "NO_PICKUP"
        : !assigned
        ? "NO_ASSIGNED"
        : pickupArrival.checkedIn
        ? pickupEarlyBonusEligible
          ? "CHECKIN_EARLY"
          : "CHECKIN_LATE"
        : "PENDING_CHECKIN",
    };
  }, [doesPickupToday, colecta.assigned, colecta.pay.base, colecta.pay.earlyBonus, pickupArrival.checkedIn, pickupEarlyBonusEligible]);

  const grandTotalToCollect = useMemo(() => {
    // Total a cobrar del día (envíos + colecta)
    return shipmentsSummary.totalACobrar + pickupPaySummary.total;
  }, [shipmentsSummary.totalACobrar, pickupPaySummary.total]);

  /** -------------------- COLECTA ACTIONS (mock) -------------------- **/
  const togglePickupToday = () => {
    // En producción: esto sería una intención/confirmación para coordinación
    setDoesPickupToday((prev) => !prev);
  };

  const updateStopStatus = (stopId, nextStatus) => {
    setColecta((prev) => ({
      ...prev,
      stops: prev.stops.map((s) =>
        s.stopId !== stopId
          ? s
          : {
              ...s,
              status: nextStatus,
              collectedAt: nextStatus === "colectado" ? new Date().toISOString() : "",
            }
      ),
    }));
  };

  const addIncident = (type, detail) => {
    const entry = { atISO: new Date().toISOString(), type, detail };
    setColecta((prev) => ({ ...prev, incidents: [...(prev.incidents || []), entry] }));
  };

  const generateQR = () => {
    const token = makeMockQRToken({ driver: username, colectaId: colecta.colectaId, dateISO: colecta.dateISO });
    setQrToken(token);
    setIsQRModalOpen(true);
  };

  const simulateCoordinatorScan = (timeHHMM) => {
    // Maqueta: simula que el coordinador escaneó y registró la llegada
    setColecta((prev) => ({
      ...prev,
      arrival: {
        checkedIn: true,
        timeHHMM: timeHHMM || nowHHMM(),
        coordinatorName: "Sofía (Coordinación)",
        device: "Android - QR Scanner",
        notes: "Check-in validado por coordinación",
      },
    }));
  };

  const resetArrival = () => {
    setColecta((prev) => ({
      ...prev,
      arrival: {
        checkedIn: false,
        timeHHMM: "",
        coordinatorName: "",
        device: "",
        notes: "",
      },
    }));
  };

  /** -------------------- DOWNLOADS -------------------- **/
  const handleDownloadPDF = () => {
    if (!filteredData.length) return;

    const doc = new jsPDF({ orientation: "landscape" });
    doc.setFontSize(14);

    const rangeLabel = dateFrom || dateTo ? ` (${dateFrom || "∞"} a ${dateTo || "∞"})` : "";
    doc.text(`Envíos de ${username}${rangeLabel}`, 14, 16);

    const headers = filteredData.length ? Object.keys(filteredData[0]) : [];
    const body = filteredData.map((row) => headers.map((h) => row[h]));

    if (typeof autoTable !== "function") {
      alert("❌ Error generando PDF. Faltan dependencias.");
      return;
    }

    autoTable(doc, {
      head: [headers],
      body,
      startY: 22,
      styles: { fontSize: 8 },
      margin: { top: 20 },
    });

    const fileRange = dateFrom || dateTo ? `_${dateFrom || "from"}-${dateTo || "to"}` : "";
    doc.save(`envios_${username}${fileRange}.pdf`);
    setShowExportOptions(false);
  };

  const handleDownloadStyledXLS = async () => {
    try {
      const res = await fetch(`${process.env.REACT_APP_BASE_URL}/driver/print`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username }),
      });

      if (!res.ok) throw new Error("Error descargando Excel");

      const blob = await res.blob();
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = `envios_${username}.xlsx`;
      link.click();
    } catch (err) {
      console.error(err);
      alert("❌ Error descargando Excel");
    }
  };

  /** -------------------- MODAL (envío) -------------------- **/
  const openShipmentModal = (row) => {
    setSelectedRow(row);
    setIsModalOpen(true);
  };

  const closeShipmentModal = () => {
    setIsModalOpen(false);
    setSelectedRow(null);
  };

  const selectedRowEntries = useMemo(() => {
    if (!selectedRow) return [];
    return Object.entries(selectedRow);
  }, [selectedRow]);

  /** -------------------- PERFIL HANDLERS -------------------- **/
  const handleProfileChange = (key, value) => setProfile((prev) => ({ ...prev, [key]: value }));

  const handlePhotoUpload = async (file) => {
    if (!file) return;

    const mb = file.size / (1024 * 1024);
    if (mb > MAX_LOCAL_FILE_MB) {
      alert(`⚠️ Archivo muy grande (${mb.toFixed(1)}MB). Máx ${MAX_LOCAL_FILE_MB}MB en esta maqueta.`);
      return;
    }

    const dataUrl = await fileToDataUrl(file);
    setProfile((prev) => ({ ...prev, photoDataUrl: dataUrl }));
  };

  const setDocToProfile = (docKey, docObjOrNull) => {
    setProfile((prev) => ({ ...prev, docs: { ...prev.docs, [docKey]: docObjOrNull } }));
  };

  const handleDocUpload = async (docKey, file) => {
    if (!file) return;

    if (!ACCEPTED_DOC_TYPES.includes(file.type)) {
      alert("⚠️ Formato no soportado. Usá JPG/PNG/WEBP o PDF.");
      return;
    }

    const mb = file.size / (1024 * 1024);
    if (mb > MAX_LOCAL_FILE_MB) {
      alert(`⚠️ Archivo muy grande (${mb.toFixed(1)}MB). Máx ${MAX_LOCAL_FILE_MB}MB en esta maqueta.`);
      return;
    }

    const dataUrl = await fileToDataUrl(file);

    setDocToProfile(docKey, {
      name: file.name,
      size: file.size,
      type: file.type,
      dataUrl,
      uploadedAt: new Date().toISOString(),
    });
  };

  const removeDoc = (docKey) => setDocToProfile(docKey, null);

  /** -------------------- ICONS -------------------- **/
  const VehicleIcon = ({ type }) => {
    if (type === "moto") {
      return (
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" className="opacity-90">
          <path d="M7 16a3 3 0 1 0 0 .01M18 16a3 3 0 1 0 0 .01" stroke="currentColor" strokeWidth="2" />
          <path d="M9 16h5l2-6h-4l-2-3H6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      );
    }
    if (type === "auto") {
      return (
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" className="opacity-90">
          <path d="M3 13l2-5h14l2 5v5H3v-5Z" stroke="currentColor" strokeWidth="2" />
          <path d="M7 18a1.5 1.5 0 1 0 0 .01M17 18a1.5 1.5 0 1 0 0 .01" stroke="currentColor" strokeWidth="2" />
        </svg>
      );
    }
    if (type === "utilitario") {
      return (
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" className="opacity-90">
          <path d="M3 14V7h12v7H3Z" stroke="currentColor" strokeWidth="2" />
          <path d="M15 10h4l2 3v1h-6v-4Z" stroke="currentColor" strokeWidth="2" />
          <path d="M7 18a1.5 1.5 0 1 0 0 .01M17 18a1.5 1.5 0 1 0 0 .01" stroke="currentColor" strokeWidth="2" />
        </svg>
      );
    }
    return (
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" className="opacity-90">
        <path d="M2 15V6h14v9H2Z" stroke="currentColor" strokeWidth="2" />
        <path d="M16 9h4l2 4v2h-6V9Z" stroke="currentColor" strokeWidth="2" />
        <path d="M7 18a1.5 1.5 0 1 0 0 .01M18 18a1.5 1.5 0 1 0 0 .01" stroke="currentColor" strokeWidth="2" />
      </svg>
    );
  };

  const SpeedPackageIcon = () => (
    <svg width="78" height="78" viewBox="0 0 64 64" fill="none" className="opacity-95">
      <path d="M6 26h16" stroke="currentColor" strokeWidth="3" strokeLinecap="round" opacity="0.6" />
      <path d="M6 34h20" stroke="currentColor" strokeWidth="3" strokeLinecap="round" opacity="0.4" />
      <path d="M10 42h14" stroke="currentColor" strokeWidth="3" strokeLinecap="round" opacity="0.3" />
      <path d="M28 18l12-6 18 9-12 6-18-9Z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M28 18v20l18 9V27" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M58 21v20l-12 6V27" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M40 12v12" stroke="currentColor" strokeWidth="2" opacity="0.8" />
    </svg>
  );

  const CheckIcon = () => (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" className="inline">
      <path d="M20 6 9 17l-5-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );

  const WarningIcon = () => (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" className="inline">
      <path
        d="M12 9v4m0 4h.01M10.3 3.3 1.9 18.1a2 2 0 0 0 1.7 3h16.8a2 2 0 0 0 1.7-3L13.7 3.3a2 2 0 0 0-3.4 0Z"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );

  const commissionLabel = `${((commission || 0) * 100).toFixed(0)}%`;

  /** -------------------- DOC DEFINITIONS -------------------- **/
  const docItems = [
    { key: "dniFrente", title: "DNI Frente", hint: "Foto o PDF" },
    { key: "dniDorso", title: "DNI Dorso", hint: "Foto o PDF" },
    { key: "licencia", title: "Licencia", hint: "Foto o PDF" },
    { key: "cedulaVerde", title: "Cédula Verde", hint: "Foto o PDF" },
    { key: "seguro", title: "Seguro", hint: "Foto o PDF" },
    { key: "constanciaMonotributo", title: "Constancia Monotributo", hint: "PDF recomendado" },
  ];

  /** -------------------- RENDER -------------------- **/
  return (
    <div className="min-h-screen bg-gray-900 text-white p-4 flex flex-col items-center">
      <div className="w-full max-w-6xl">
        {/* HEADER */}
        <div className="flex items-center justify-between gap-3 mb-4">
          <h2 className="text-3xl text-cyan-400 font-bold">🚚 Lynx Driver — {profile.fullName?.trim() ? profile.fullName : username}</h2>

          <div className="flex items-center gap-2">
            <button
              onClick={() => setActiveTab("shipments")}
              className={`px-4 py-2 rounded-lg border transition ${
                activeTab === "shipments" ? "bg-cyan-500 text-black border-cyan-400" : "bg-gray-800 border-gray-700 hover:bg-gray-700"
              }`}
            >
              📦 Envíos
            </button>
            <button
              onClick={() => setActiveTab("profile")}
              className={`px-4 py-2 rounded-lg border transition ${
                activeTab === "profile" ? "bg-cyan-500 text-black border-cyan-400" : "bg-gray-800 border-gray-700 hover:bg-gray-700"
              }`}
            >
              👤 Mi Perfil
            </button>
          </div>
        </div>

        {/* TOP BAR */}
        <div className="mb-4 flex items-center gap-3 relative flex-wrap">
          <button
            onClick={dataRequest}
            className="bg-lime-500 text-black font-semibold px-4 py-2 rounded-lg hover:brightness-110 transition shadow-lg"
          >
            <span className="inline-flex items-center gap-2">📦💨 <span>Toque aquí para comenzar</span></span>
          </button>

          {/* Badge driver */}
          <div className="bg-gray-800 border border-gray-700 rounded-xl px-4 py-2 flex items-center gap-3">
            <div className="w-9 h-9 rounded-full overflow-hidden border border-gray-700 bg-gray-900 flex items-center justify-center">
              {profile.photoDataUrl ? (
                <img src={profile.photoDataUrl} alt="profile" className="w-full h-full object-cover" />
              ) : (
                <span className="text-gray-500 text-xs">Foto</span>
              )}
            </div>

            <div className="flex flex-col leading-tight">
              <div className="text-sm text-gray-200 font-semibold">{profile.fullName?.trim() ? profile.fullName : username}</div>
              <div className="text-xs text-gray-400">
                Vehículo: <span className="text-lime-300 font-semibold">{VEHICLE_LABEL[profile.vehicleType]}</span> | Comisión: {commissionLabel}
              </div>
            </div>
          </div>

          {/* Download */}
          {activeTab === "shipments" && filteredData.length > 0 && (
            <div className="relative ml-auto">
              <button
                onClick={() => setShowExportOptions((prev) => !prev)}
                className="bg-blue-500 text-white font-semibold px-4 py-2 rounded-lg hover:brightness-110 transition shadow-lg"
              >
                📥 Descargar
              </button>

              {showExportOptions && (
                <div className="absolute right-0 mt-2 bg-gray-800 rounded-lg shadow-lg border border-gray-700 z-50 w-44">
                  <button onClick={handleDownloadPDF} className="block w-full text-left px-4 py-2 hover:bg-gray-700 text-sm">
                    📄 PDF (rango)
                  </button>
                  <button onClick={handleDownloadStyledXLS} className="block w-full text-left px-4 py-2 hover:bg-gray-700 text-sm">
                    📊 Excel (.xlsx)
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* TAB: SHIPMENTS */}
        {activeTab === "shipments" && (
          <>
            {/* COLECTA MODULE */}
            <div className="w-full mb-4 grid grid-cols-1 lg:grid-cols-3 gap-4">
              {/* Colecta status */}
              <div className="bg-gray-950 border border-gray-700 rounded-xl p-4">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-lg font-bold text-cyan-300">🧾 Colecta</div>
                    <div className="text-xs text-gray-400 mt-1">
                      {pickupIsAvailable ? (
                        <span className="text-lime-300 font-semibold">Asignada</span>
                      ) : (
                        <span className="text-gray-500">No asignada</span>
                      )}{" "}
                      {pickupIsAvailable ? (
                        <span className="text-gray-500">· ID {colecta.colectaId} · {colecta.dateISO}</span>
                      ) : null}
                    </div>
                  </div>

                  <div className="text-right">
                    <div className="text-xs text-gray-400">Progreso</div>
                    <div className="text-sm font-semibold">
                      {pickupProgress.done}/{pickupProgress.total} ({pickupProgress.pct}%)
                    </div>
                  </div>
                </div>

                <div className="mt-4 bg-black border border-gray-800 rounded-xl p-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-sm text-gray-200 font-semibold">Hago colecta hoy</div>
                      <div className="text-xs text-gray-500">
                        Confirmación operativa (maqueta). El pago se valida con check-in.
                      </div>
                    </div>

                    <button
                      onClick={togglePickupToday}
                      disabled={!pickupIsAvailable}
                      className={`w-14 h-8 rounded-full border transition relative ${
                        !pickupIsAvailable
                          ? "bg-gray-800 border-gray-700 opacity-50 cursor-not-allowed"
                          : doesPickupToday
                          ? "bg-lime-500 border-lime-400"
                          : "bg-gray-800 border-gray-700"
                      }`}
                      title={!pickupIsAvailable ? "No hay colecta asignada" : "Activar/desactivar colecta"}
                    >
                      <span
                        className={`absolute top-1 w-6 h-6 rounded-full bg-black/70 border border-black/30 transition ${
                          doesPickupToday ? "left-7" : "left-1"
                        }`}
                      />
                    </button>
                  </div>

                  {!pickupIsAvailable && (
                    <div className="mt-3 text-xs text-yellow-300 flex items-center gap-2">
                      <WarningIcon /> No hay colecta asignada. Contactá a coordinación.
                    </div>
                  )}
                </div>

                <div className="mt-4 flex items-center gap-2 flex-wrap">
                  <button
                    onClick={() => setIsPickupModalOpen(true)}
                    disabled={!pickupIsAvailable}
                    className={`px-3 py-2 rounded-lg text-sm font-semibold border transition ${
                      pickupIsAvailable
                        ? "bg-gray-800 hover:bg-gray-700 border-gray-700"
                        : "bg-gray-800 border-gray-700 opacity-50 cursor-not-allowed"
                    }`}
                  >
                    Ver colecta
                  </button>

                  <button
                    onClick={() => {
                      if (!pickupIsAvailable) return;
                      // Acceso rápido: marcar el primer punto como "colectado" para demo
                      const firstPending = colecta.stops.find((s) => s.status === "pendiente");
                      if (firstPending) updateStopStatus(firstPending.stopId, "colectado");
                      else alert("No hay puntos pendientes.");
                    }}
                    disabled={!pickupIsAvailable}
                    className={`px-3 py-2 rounded-lg text-sm font-semibold border transition ${
                      pickupIsAvailable
                        ? "bg-gray-800 hover:bg-gray-700 border-gray-700"
                        : "bg-gray-800 border-gray-700 opacity-50 cursor-not-allowed"
                    }`}
                    title="Demo: marca un punto como colectado"
                  >
                    Demo: marcar 1 punto
                  </button>

                  <button
                    onClick={() => {
                      if (!pickupIsAvailable) return;
                      addIncident("traffic", "Demora por tránsito fuerte en acceso.");
                      alert("Incidencia registrada (mock).");
                    }}
                    disabled={!pickupIsAvailable}
                    className={`px-3 py-2 rounded-lg text-sm font-semibold border transition ${
                      pickupIsAvailable
                        ? "bg-gray-800 hover:bg-gray-700 border-gray-700"
                        : "bg-gray-800 border-gray-700 opacity-50 cursor-not-allowed"
                    }`}
                  >
                    Reportar incidencia
                  </button>
                </div>

                {pickupProgress.hasIncidents && (
                  <div className="mt-4 text-xs text-yellow-300 flex items-center gap-2">
                    <WarningIcon /> Hay incidencias registradas. Revisar en el modal de colecta.
                  </div>
                )}
              </div>

              {/* Pago colecta */}
              <div className="bg-gray-950 border border-gray-700 rounded-xl p-4">
                <div className="text-lg font-bold text-yellow-400">💰 Pago Colecta</div>
                <div className="text-xs text-gray-400 mt-1">
                  Base ${COLECTA_BASE_PAY} · Bonus +${COLECTA_EARLY_BONUS} si llega antes de las 15:00 (validado por QR)
                </div>

                <div className="mt-4 grid grid-cols-1 gap-3">
                  <div className="bg-black border border-gray-800 rounded-xl p-3">
                    <div className="text-xs text-gray-400">Estado</div>
                    <div className="text-sm font-semibold mt-1">
                      {pickupPaySummary.status === "NO_PICKUP" && <span className="text-gray-400">No hace colecta hoy</span>}
                      {pickupPaySummary.status === "NO_ASSIGNED" && <span className="text-red-300">Sin asignación</span>}
                      {pickupPaySummary.status === "PENDING_CHECKIN" && <span className="text-cyan-300">Esperando check-in (QR)</span>}
                      {pickupPaySummary.status === "CHECKIN_EARLY" && <span className="text-lime-300">Check-in antes de las 15:00</span>}
                      {pickupPaySummary.status === "CHECKIN_LATE" && <span className="text-yellow-300">Check-in después de las 15:00</span>}
                    </div>

                    {pickupArrival.checkedIn ? (
                      <div className="text-xs text-gray-500 mt-2">
                        Hora registrada: <span className="text-gray-200 font-semibold">{pickupArrival.timeHHMM}</span> ·{" "}
                        {pickupArrival.coordinatorName}
                      </div>
                    ) : (
                      <div className="text-xs text-gray-500 mt-2">
                        Depósito: <span className="text-gray-200 font-semibold">{colecta.deposit.name}</span> · {colecta.deposit.address}
                      </div>
                    )}
                  </div>

                  <div className="bg-black border border-gray-800 rounded-xl p-3">
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="text-xs text-gray-400">Pago base</div>
                        <div className="text-lg font-bold text-white">${formatMoney(pickupPaySummary.base)}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-xs text-gray-400">Bonus llegada</div>
                        <div className="text-lg font-bold text-lime-300">+${formatMoney(pickupPaySummary.earlyBonus)}</div>
                      </div>
                    </div>

                    <div className="mt-3 border-t border-gray-800 pt-3 flex items-center justify-between">
                      <div className="text-sm text-gray-300 font-semibold">Total colecta</div>
                      <div className="text-xl font-bold text-yellow-400">${formatMoney(pickupPaySummary.total)}</div>
                    </div>
                  </div>

                  <div className="flex gap-2 flex-wrap">
                    <button
                      onClick={generateQR}
                      disabled={!pickupIsAvailable || !doesPickupToday}
                      className={`px-3 py-2 rounded-lg text-sm font-semibold border transition ${
                        pickupIsAvailable && doesPickupToday
                          ? "bg-cyan-500 text-black border-cyan-400 hover:brightness-110"
                          : "bg-gray-800 border-gray-700 opacity-50 cursor-not-allowed"
                      }`}
                      title="Mostrar QR para que coordinación lo escanee al llegar"
                    >
                      Mostrar QR (llegada)
                    </button>

                    <button
                      onClick={() => simulateCoordinatorScan("14:40")}
                      disabled={!pickupIsAvailable || !doesPickupToday}
                      className={`px-3 py-2 rounded-lg text-sm font-semibold border transition ${
                        pickupIsAvailable && doesPickupToday
                          ? "bg-gray-800 border-gray-700 hover:bg-gray-700"
                          : "bg-gray-800 border-gray-700 opacity-50 cursor-not-allowed"
                      }`}
                      title="Demo: simula escaneo antes de las 15"
                    >
                      Demo: scan 14:40
                    </button>

                    <button
                      onClick={() => simulateCoordinatorScan("15:20")}
                      disabled={!pickupIsAvailable || !doesPickupToday}
                      className={`px-3 py-2 rounded-lg text-sm font-semibold border transition ${
                        pickupIsAvailable && doesPickupToday
                          ? "bg-gray-800 border-gray-700 hover:bg-gray-700"
                          : "bg-gray-800 border-gray-700 opacity-50 cursor-not-allowed"
                      }`}
                      title="Demo: simula escaneo después de las 15"
                    >
                      Demo: scan 15:20
                    </button>

                    <button
                      onClick={resetArrival}
                      className="px-3 py-2 rounded-lg text-sm font-semibold border bg-gray-800 border-gray-700 hover:bg-gray-700"
                      title="Reinicia el check-in (solo demo)"
                    >
                      Reset check-in
                    </button>
                  </div>

                  <div className="text-xs text-gray-500">
                    Recomendación: el QR debería ser un token con expiración y firmado por backend.
                  </div>
                </div>
              </div>

              {/* Total día */}
              <div className="bg-gray-950 border border-gray-700 rounded-xl p-4">
                <div className="text-lg font-bold text-lime-300">📌 Total del día</div>
                <div className="text-xs text-gray-400 mt-1">Envíos (neto + bonus) + pago colecta</div>

                <div className="mt-4 space-y-3">
                  <div className="bg-black border border-gray-800 rounded-xl p-3">
                    <div className="text-xs text-gray-400">Envíos</div>
                    <div className="text-lg font-bold text-yellow-400">${formatMoney(shipmentsSummary.totalACobrar)}</div>
                    <div className="text-xs text-gray-500 mt-1">
                      Neto: ${formatMoney(shipmentsSummary.netoTotal)} · Bonus: ${formatMoney(shipmentsSummary.bonusTotal)} · Envios: {shipmentsSummary.totalEnvios}
                    </div>
                  </div>

                  <div className="bg-black border border-gray-800 rounded-xl p-3">
                    <div className="text-xs text-gray-400">Colecta</div>
                    <div className="text-lg font-bold text-yellow-400">${formatMoney(pickupPaySummary.total)}</div>
                    <div className="text-xs text-gray-500 mt-1">
                      Base: ${formatMoney(pickupPaySummary.base)} · Bonus: ${formatMoney(pickupPaySummary.earlyBonus)}
                    </div>
                  </div>

                  <div className="bg-black border border-gray-800 rounded-xl p-3">
                    <div className="text-xs text-gray-400">TOTAL A COBRAR</div>
                    <div className="text-2xl font-extrabold text-cyan-300">${formatMoney(grandTotalToCollect)}</div>
                  </div>

                  <div className="text-xs text-gray-500">
                    Nota: este total es una <b>maqueta</b>. El backend definirá validaciones reales y liquidación.
                  </div>
                </div>
              </div>
            </div>

            {/* RANGO FECHAS (envíos) */}
            {rawData.length > 0 && (
              <div className="mb-4 flex flex-col sm:flex-row items-start sm:items-center gap-3 bg-gray-800 border border-gray-700 rounded-xl px-4 py-3 shadow-lg">
                <div className="flex items-center gap-2">
                  <span className="text-sm text-gray-200 font-semibold">📅 Desde</span>
                  <input
                    type="date"
                    value={dateFrom}
                    onChange={(e) => setDateFrom(e.target.value)}
                    className="bg-gray-900 text-white border border-gray-700 rounded-lg px-3 py-2 text-sm"
                  />
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-sm text-gray-200 font-semibold">Hasta</span>
                  <input
                    type="date"
                    value={dateTo}
                    onChange={(e) => setDateTo(e.target.value)}
                    className="bg-gray-900 text-white border border-gray-700 rounded-lg px-3 py-2 text-sm"
                  />
                </div>

                <div className="flex items-center gap-2">
                  <button onClick={() => setQuickRange("today")} className="text-xs bg-gray-700 hover:bg-gray-600 px-3 py-2 rounded-lg">
                    Hoy
                  </button>
                  <button onClick={() => setQuickRange("week")} className="text-xs bg-gray-700 hover:bg-gray-600 px-3 py-2 rounded-lg">
                    Últimos 7 días
                  </button>
                  <button
                    onClick={() => {
                      setDateFrom("");
                      setDateTo("");
                    }}
                    className="text-xs bg-gray-700 hover:bg-gray-600 px-3 py-2 rounded-lg"
                    title="Quitar filtro"
                  >
                    Limpiar
                  </button>
                </div>
              </div>
            )}

            {/* LISTADO ENVIOS */}
            {rawData.length > 0 ? (
              <div className="w-full flex gap-4 relative z-10">
                <div className="w-2/3">
                  <div className="border border-gray-700 rounded-lg p-3 bg-gray-950">
                    <div className="flex items-center justify-between mb-3">
                      <h3 className="text-lg font-bold text-lime-300">📱 Envíos (vista rápida)</h3>
                      <span className="text-sm text-gray-400">Mostrando: {cards.length}</span>
                    </div>

                    <div className="space-y-3 max-h-[70vh] overflow-auto pr-1">
                      {cards.map((c) => (
                        <button
                          key={c.key}
                          onClick={() => openShipmentModal(c.row)}
                          className="w-full text-left bg-gray-900 hover:bg-gray-800 transition border border-gray-800 rounded-xl p-4 shadow"
                        >
                          <div className="text-base sm:text-lg font-semibold text-white leading-snug">{c.direccion}</div>

                          <div className="mt-2 text-sm text-cyan-300 font-semibold">
                            {c.estado}
                            {c.row?._penalized_day ? (
                              <span className="ml-2 text-xs text-red-300">(castigo: se anulan bonus del día de colecta)</span>
                            ) : null}
                          </div>

                          <div className="mt-2 flex items-end justify-between gap-3">
                            <div className="text-sm text-gray-300">{c.nombre}</div>

                            <div className="text-right">
                              <div className="text-lg font-bold text-yellow-400">${formatMoney(c.neto)}</div>
                              <div className="text-xs text-gray-300">
                                Bonus:{" "}
                                {c.bonus > 0 ? (
                                  <span className="text-lime-300 font-semibold">+${c.bonus}</span>
                                ) : (
                                  <span className="text-gray-500">$0</span>
                                )}
                              </div>
                            </div>
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="w-1/3 bg-black text-white p-4 rounded-lg shadow-lg flex flex-col justify-center">
                  <h3 className="text-xl font-bold text-yellow-400 mb-4">📦 Resumen Envíos</h3>

                  <p className="mb-2 text-lg">
                    <span className="text-white font-semibold">Total de envíos:</span> {shipmentsSummary.totalEnvios}
                  </p>

                  <p className="mb-2 text-lg">
                    <span className="text-white font-semibold">Comisión (por vehículo):</span> {commissionLabel}
                  </p>

                  <p className="mb-2 text-lg">
                    <span className="text-white font-semibold">Neto (con comisión):</span> ${formatMoney(shipmentsSummary.netoTotal)}
                  </p>

                  <p className="mb-2 text-lg">
                    <span className="text-white font-semibold">Bonus:</span>{" "}
                    <span className="text-lime-300 font-semibold">${formatMoney(shipmentsSummary.bonusTotal)}</span>
                  </p>

                  <p className="text-lg font-semibold text-yellow-400">Total envíos: ${formatMoney(shipmentsSummary.totalACobrar)}</p>
                </div>
              </div>
            ) : (
              <button onClick={dataRequest} className="w-full text-left bg-gray-950 border border-gray-700 rounded-2xl p-10 hover:bg-gray-900 transition shadow-lg">
                <div className="flex items-center gap-6">
                  <div className="text-cyan-300">
                    <SpeedPackageIcon />
                  </div>

                  <div className="flex-1">
                    <div className="text-2xl font-bold text-white">Toque aquí para comenzar</div>
                    <div className="mt-2 text-sm text-gray-400 leading-relaxed">
                      Cargá tus envíos y empezá a ver el detalle día por día, neto con comisión, bonus y el total a cobrar.
                    </div>

                    <div className="mt-5 inline-flex items-center gap-2 bg-cyan-500 text-black font-semibold px-4 py-2 rounded-xl">📦💨 Iniciar</div>
                  </div>
                </div>
              </button>
            )}
          </>
        )}

        {/* TAB: PROFILE */}
        {activeTab === "profile" && (
          <div className="bg-gray-950 border border-gray-700 rounded-xl p-5">
            <div className="flex items-start gap-5 flex-col md:flex-row">
              {/* LEFT */}
              <div className="w-full md:w-1/3">
                <div className="bg-black border border-gray-800 rounded-xl p-4">
                  <div className="text-sm text-gray-300 font-semibold mb-3">Foto de perfil</div>

                  {profile.photoDataUrl ? (
                    <div className="relative">
                      <div className="w-full aspect-square rounded-2xl overflow-hidden border border-gray-700 bg-gray-900">
                        <img src={profile.photoDataUrl} alt="profile" className="w-full h-full object-cover" />
                      </div>

                      <div className="mt-3 flex gap-2">
                        <label className="cursor-pointer bg-gray-800 hover:bg-gray-700 border border-gray-700 px-3 py-2 rounded-lg text-sm">
                          Reemplazar
                          <input type="file" accept="image/*" className="hidden" onChange={(e) => handlePhotoUpload(e.target.files?.[0] || null)} />
                        </label>
                        <button onClick={() => setProfile((prev) => ({ ...prev, photoDataUrl: "" }))} className="bg-gray-800 hover:bg-gray-700 border border-gray-700 px-3 py-2 rounded-lg text-sm">
                          Quitar
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="border border-dashed border-gray-700 rounded-2xl p-6 bg-gray-900">
                      <div className="text-sm text-gray-300 font-semibold">Subir foto</div>
                      <div className="text-xs text-gray-500 mt-1">JPG/PNG/WEBP</div>

                      <label className="mt-4 inline-flex cursor-pointer items-center gap-2 bg-cyan-500 text-black font-semibold px-4 py-2 rounded-xl">
                        📷 Cargar
                        <input type="file" accept="image/*" className="hidden" onChange={(e) => handlePhotoUpload(e.target.files?.[0] || null)} />
                      </label>
                    </div>
                  )}

                  <div className="text-xs text-gray-500 mt-3">(Maqueta) Se guarda local. Luego se conecta al backend.</div>
                </div>

                <div className="mt-4 bg-black border border-gray-800 rounded-xl p-4">
                  <div className="flex items-center justify-between mb-3">
                    <div className="text-sm text-gray-300 font-semibold">Tipo de vehículo</div>
                    <div className="text-xs text-gray-400">Comisión: {commissionLabel}</div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    {Object.keys(VEHICLE_LABEL).map((vt) => {
                      const active = profile.vehicleType === vt;
                      return (
                        <button
                          key={vt}
                          onClick={() => handleProfileChange("vehicleType", vt)}
                          className={`p-3 rounded-xl border text-left transition ${
                            active ? "bg-cyan-500 text-black border-cyan-400" : "bg-gray-900 border-gray-800 hover:bg-gray-800"
                          }`}
                        >
                          <div className="flex items-center gap-3">
                            <div className={active ? "text-black" : "text-white"}>
                              <VehicleIcon type={vt} />
                            </div>
                            <div>
                              <div className="font-semibold">{VEHICLE_LABEL[vt]}</div>
                              <div className={`text-xs ${active ? "text-black/70" : "text-gray-400"}`}>
                                {(VEHICLE_COMMISSION[vt] * 100).toFixed(0)}% comisión
                              </div>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* RIGHT */}
              <div className="w-full md:w-2/3">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <Field label="Nombre y apellido" value={profile.fullName} onChange={(v) => handleProfileChange("fullName", v)} />
                  <Field label="DNI" value={profile.dni} onChange={(v) => handleProfileChange("dni", v)} />

                  <Field label="Fecha de nacimiento" type="date" value={profile.birthDate} onChange={(v) => handleProfileChange("birthDate", v)} />
                  <Field label="Teléfono" value={profile.phone} onChange={(v) => handleProfileChange("phone", v)} />

                  <Field label="Teléfono de emergencia" value={profile.emergencyPhone} onChange={(v) => handleProfileChange("emergencyPhone", v)} />
                  <Field label="Patente" value={profile.plate} onChange={(v) => handleProfileChange("plate", v)} />

                  <Field label="Marca" value={profile.vehicleBrand} onChange={(v) => handleProfileChange("vehicleBrand", v)} />
                  <Field label="Modelo" value={profile.vehicleModel} onChange={(v) => handleProfileChange("vehicleModel", v)} />
                </div>

                <div className="mt-6 bg-black border border-gray-800 rounded-xl p-4">
                  <div className="text-sm text-gray-300 font-semibold mb-3">Documentación (preview)</div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <Field label="N° Licencia" value={profile.licenseNumber} onChange={(v) => handleProfileChange("licenseNumber", v)} />
                    <Field label="Vencimiento Licencia" type="date" value={profile.licenseExpiry} onChange={(v) => handleProfileChange("licenseExpiry", v)} />

                    <Field label="Vencimiento Cédula Verde" type="date" value={profile.cedulaVerdeExpiry} onChange={(v) => handleProfileChange("cedulaVerdeExpiry", v)} />

                    <Field label="Aseguradora" value={profile.insuranceCompany} onChange={(v) => handleProfileChange("insuranceCompany", v)} />
                    <Field label="Póliza" value={profile.insurancePolicy} onChange={(v) => handleProfileChange("insurancePolicy", v)} />
                    <Field label="Vencimiento Seguro" type="date" value={profile.insuranceExpiry} onChange={(v) => handleProfileChange("insuranceExpiry", v)} />
                  </div>

                  <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
                    {docItems.map((it) => (
                      <DocPreviewCard
                        key={it.key}
                        title={it.title}
                        hint={it.hint}
                        doc={profile.docs[it.key]}
                        onUpload={(file) => handleDocUpload(it.key, file)}
                        onRemove={() => removeDoc(it.key)}
                      />
                    ))}
                  </div>

                  <div className="mt-3 text-xs text-gray-500">
                    Soporta: JPG/PNG/WEBP/PDF. (Maqueta localStorage, máx {MAX_LOCAL_FILE_MB}MB por archivo.)
                  </div>
                </div>

                <div className="mt-6 bg-black border border-gray-800 rounded-xl p-4">
                  <div className="text-sm text-gray-300 font-semibold mb-3">AFIP / Monotributo</div>

                  <div className="flex items-center gap-3 mb-4">
                    <input type="checkbox" checked={!!profile.monotributo} onChange={(e) => handleProfileChange("monotributo", e.target.checked)} />
                    <span className="text-sm text-gray-200">Tiene Monotributo</span>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <Field label="CUIT" value={profile.cuit} onChange={(v) => handleProfileChange("cuit", v)} placeholder="Ej: 20-12345678-9" />
                    <Field label="Categoría" value={profile.category} onChange={(v) => handleProfileChange("category", v)} placeholder="Ej: B / C / D" />
                    <Field label="Alta en AFIP" type="date" value={profile.afipAltaDate} onChange={(v) => handleProfileChange("afipAltaDate", v)} />
                  </div>
                </div>

                <div className="mt-6 flex items-center justify-end gap-2">
                  <button
                    onClick={() => {
                      localStorage.removeItem(profileStorageKey);
                      setProfile({
                        photoDataUrl: "",
                        fullName: "",
                        dni: "",
                        birthDate: "",
                        phone: "",
                        emergencyPhone: "",
                        vehicleType: "auto",
                        vehicleBrand: "",
                        vehicleModel: "",
                        plate: "",
                        licenseNumber: "",
                        licenseExpiry: "",
                        cedulaVerdeExpiry: "",
                        insuranceCompany: "",
                        insurancePolicy: "",
                        insuranceExpiry: "",
                        monotributo: false,
                        afipAltaDate: "",
                        cuit: "",
                        category: "",
                        docs: {
                          licencia: null,
                          cedulaVerde: null,
                          seguro: null,
                          dniFrente: null,
                          dniDorso: null,
                          constanciaMonotributo: null,
                        },
                      });
                      alert("Perfil local reiniciado.");
                    }}
                    className="bg-gray-800 hover:bg-gray-700 border border-gray-700 px-4 py-2 rounded-lg text-sm"
                  >
                    Reset local
                  </button>

                  <button
                    onClick={() => alert("Guardado (mock): persiste en localStorage. Luego se conecta al backend.")}
                    className="bg-cyan-500 text-black font-semibold px-4 py-2 rounded-lg hover:brightness-110 transition"
                  >
                    Guardar cambios
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* MODAL: DETALLE ENVIO */}
        {isModalOpen && (
          <div className="fixed inset-0 bg-black/70 z-[999] flex items-center justify-center p-4" onClick={closeShipmentModal}>
            <div className="w-full max-w-3xl bg-gray-900 border border-gray-700 rounded-2xl shadow-2xl" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between p-4 border-b border-gray-700">
                <div>
                  <div className="text-lg font-bold text-cyan-300">Detalle del envío</div>
                  <div className="text-xs text-gray-400">{selectedRow?.numero_tracking ? `Tracking: ${selectedRow.numero_tracking}` : ""}</div>
                </div>
                <button onClick={closeShipmentModal} className="bg-gray-700 hover:bg-gray-600 px-3 py-2 rounded-lg text-sm">
                  Cerrar
                </button>
              </div>

              <div className="p-4 max-h-[70vh] overflow-auto">
                <div className="mb-4 grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="bg-black rounded-xl p-3 border border-gray-800">
                    <div className="text-xs text-gray-400">Precio neto (comisión aplicada)</div>
                    <div className="text-xl font-bold text-yellow-400">${formatMoney(selectedRow?._neto_envio)}</div>
                  </div>
                  <div className="bg-black rounded-xl p-3 border border-gray-800">
                    <div className="text-xs text-gray-400">Bonus</div>
                    <div className="text-xl font-bold text-lime-300">+${Number(selectedRow?.BONUS || 0).toFixed(0)}</div>
                  </div>
                  <div className="bg-black rounded-xl p-3 border border-gray-800">
                    <div className="text-xs text-gray-400">Total</div>
                    <div className="text-xl font-bold text-cyan-300">
                      ${formatMoney(Number(selectedRow?._neto_envio || 0) + Number(selectedRow?.BONUS || 0))}
                    </div>
                  </div>
                </div>

                <div className="border border-gray-700 rounded-xl overflow-hidden">
                  <div className="bg-gray-800 px-4 py-2 text-sm font-semibold text-lime-300">Datos completos</div>
                  <div className="divide-y divide-gray-800">
                    {selectedRowEntries.map(([k, v]) => (
                      <div key={k} className="flex gap-3 px-4 py-2">
                        <div className="w-48 text-xs text-gray-400 break-words">{k}</div>
                        <div className="flex-1 text-sm text-white break-words">{v === null || v === undefined || v === "" ? "-" : String(v)}</div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="mt-4 text-xs text-gray-400">
                  Nota: el bonus depende de <b>fecha_estado</b> y el castigo se evalúa por <b>fecha_colecta</b>.
                </div>
              </div>
            </div>
          </div>
        )}

        {/* MODAL: COLECTA */}
        {isPickupModalOpen && (
          <div className="fixed inset-0 bg-black/70 z-[999] flex items-center justify-center p-4" onClick={() => setIsPickupModalOpen(false)}>
            <div className="w-full max-w-4xl bg-gray-900 border border-gray-700 rounded-2xl shadow-2xl" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between p-4 border-b border-gray-700">
                <div>
                  <div className="text-lg font-bold text-cyan-300">Colecta asignada</div>
                  <div className="text-xs text-gray-400">
                    ID {colecta.colectaId} · {colecta.dateISO} · Depósito: {colecta.deposit.name} ({colecta.deposit.address})
                  </div>
                </div>
                <button onClick={() => setIsPickupModalOpen(false)} className="bg-gray-700 hover:bg-gray-600 px-3 py-2 rounded-lg text-sm">
                  Cerrar
                </button>
              </div>

              <div className="p-4 max-h-[75vh] overflow-auto">
                {/* Summary */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mb-4">
                  <div className="bg-black border border-gray-800 rounded-xl p-3">
                    <div className="text-xs text-gray-400">Inicio sugerido</div>
                    <div className="text-lg font-bold text-white">{colecta.route.plannedStart}</div>
                    <div className="text-xs text-gray-500 mt-1">{colecta.route.notes}</div>
                  </div>

                  <div className="bg-black border border-gray-800 rounded-xl p-3">
                    <div className="text-xs text-gray-400">Progreso</div>
                    <div className="text-lg font-bold text-lime-300">
                      {pickupProgress.done}/{pickupProgress.total} <span className="text-gray-500">({pickupProgress.pct}%)</span>
                    </div>
                    <div className="mt-2 w-full h-2 bg-gray-800 rounded-full overflow-hidden">
                      <div className="h-full bg-lime-500" style={{ width: `${pickupProgress.pct}%` }} />
                    </div>
                  </div>

                  <div className="bg-black border border-gray-800 rounded-xl p-3">
                    <div className="text-xs text-gray-400">Llegada depósito</div>
                    {colecta.arrival.checkedIn ? (
                      <div className="text-sm text-gray-200 mt-1">
                        <span className="text-lime-300 font-semibold inline-flex items-center gap-2">
                          <CheckIcon /> Check-in {colecta.arrival.timeHHMM}
                        </span>
                        <div className="text-xs text-gray-500 mt-1">{colecta.arrival.coordinatorName}</div>
                      </div>
                    ) : (
                      <div className="text-sm text-cyan-300 mt-1">Pendiente de QR</div>
                    )}
                    <div className="text-xs text-gray-500 mt-2">{colecta.deposit.earlyBonusRule}</div>
                  </div>
                </div>

                {/* Stops */}
                <div className="mb-4">
                  <div className="text-sm font-semibold text-yellow-400 mb-2">📍 Puntos de colecta</div>
                  <div className="space-y-3">
                    {colecta.stops.map((s, idx) => {
                      const badge =
                        s.status === "colectado" ? (
                          <span className="text-xs px-2 py-1 rounded-full bg-lime-500 text-black font-semibold">COLECTADO</span>
                        ) : s.status === "incidencia" ? (
                          <span className="text-xs px-2 py-1 rounded-full bg-yellow-500 text-black font-semibold">INCIDENCIA</span>
                        ) : (
                          <span className="text-xs px-2 py-1 rounded-full bg-gray-800 text-gray-200 border border-gray-700">PENDIENTE</span>
                        );

                      return (
                        <div key={s.stopId} className="bg-gray-950 border border-gray-800 rounded-xl p-4">
                          <div className="flex items-start justify-between gap-3">
                            <div>
                              <div className="text-base font-bold text-white">
                                {idx + 1}. {s.nombre_fantasia}
                              </div>
                              <div className="text-sm text-gray-300 mt-1">{s.address}</div>
                              <div className="text-xs text-gray-500 mt-2">
                                Corte: <span className="text-gray-200 font-semibold">{s.cutoff}</span> · Contacto: {s.contact} · Tel: {s.phone}
                              </div>
                              {s.notes ? <div className="text-xs text-gray-500 mt-2">Notas: {s.notes}</div> : null}
                              {s.collectedAt ? <div className="text-xs text-gray-600 mt-2">Colectado: {new Date(s.collectedAt).toLocaleString()}</div> : null}
                            </div>

                            <div className="text-right space-y-2">
                              <div>{badge}</div>

                              <div className="flex gap-2 flex-wrap justify-end">
                                <button
                                  onClick={() => updateStopStatus(s.stopId, "colectado")}
                                  className="text-xs bg-lime-500 text-black font-semibold px-3 py-2 rounded-lg hover:brightness-110"
                                >
                                  Marcar colectado
                                </button>
                                <button
                                  onClick={() => {
                                    updateStopStatus(s.stopId, "incidencia");
                                    addIncident("stop_issue", `Incidencia en ${s.nombre_fantasia}: ${s.address}`);
                                  }}
                                  className="text-xs bg-yellow-500 text-black font-semibold px-3 py-2 rounded-lg hover:brightness-110"
                                >
                                  Marcar incidencia
                                </button>
                                <button onClick={() => updateStopStatus(s.stopId, "pendiente")} className="text-xs bg-gray-800 border border-gray-700 px-3 py-2 rounded-lg hover:bg-gray-700">
                                  Reset
                                </button>
                              </div>

                              <div className="text-xs text-gray-600">Tip: luego agregamos botón “Abrir en Maps”.</div>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Incidents */}
                <div className="bg-black border border-gray-800 rounded-xl p-4">
                  <div className="text-sm font-semibold text-yellow-400 mb-2">⚠️ Incidencias</div>
                  {colecta.incidents?.length ? (
                    <div className="space-y-2">
                      {colecta.incidents.map((inc, i) => (
                        <div key={i} className="text-xs text-gray-300 border border-gray-800 rounded-lg p-2 bg-gray-950">
                          <div className="text-gray-500">{new Date(inc.atISO).toLocaleString()} · {inc.type}</div>
                          <div className="mt-1">{inc.detail}</div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-xs text-gray-500">No hay incidencias registradas.</div>
                  )}

                  <div className="mt-3 flex gap-2 flex-wrap">
                    <button
                      onClick={() => {
                        addIncident("seller_closed", "El seller estaba cerrado al llegar.");
                        alert("Incidencia agregada.");
                      }}
                      className="text-xs bg-gray-800 border border-gray-700 px-3 py-2 rounded-lg hover:bg-gray-700"
                    >
                      + Seller cerrado
                    </button>
                    <button
                      onClick={() => {
                        addIncident("missing_packages", "Faltan paquetes / se entregó parcial.");
                        alert("Incidencia agregada.");
                      }}
                      className="text-xs bg-gray-800 border border-gray-700 px-3 py-2 rounded-lg hover:bg-gray-700"
                    >
                      + Faltan paquetes
                    </button>
                    <button
                      onClick={() => {
                        addIncident("traffic", "Tránsito fuerte / demoras.");
                        alert("Incidencia agregada.");
                      }}
                      className="text-xs bg-gray-800 border border-gray-700 px-3 py-2 rounded-lg hover:bg-gray-700"
                    >
                      + Tránsito
                    </button>
                  </div>
                </div>

                <div className="mt-4 text-xs text-gray-500">
                  Backend futuro: la colecta debería venir de DB, con sellers, direcciones, cortes, orden y validaciones.
                </div>
              </div>
            </div>
          </div>
        )}

        {/* MODAL: QR */}
        {isQRModalOpen && (
          <div className="fixed inset-0 bg-black/70 z-[999] flex items-center justify-center p-4" onClick={() => setIsQRModalOpen(false)}>
            <div className="w-full max-w-xl bg-gray-900 border border-gray-700 rounded-2xl shadow-2xl" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between p-4 border-b border-gray-700">
                <div>
                  <div className="text-lg font-bold text-cyan-300">QR de llegada al depósito (maqueta)</div>
                  <div className="text-xs text-gray-400">
                    Colecta {colecta.colectaId} · {colecta.dateISO} · Driver: {username}
                  </div>
                </div>
                <button onClick={() => setIsQRModalOpen(false)} className="bg-gray-700 hover:bg-gray-600 px-3 py-2 rounded-lg text-sm">
                  Cerrar
                </button>
              </div>

              <div className="p-4">
                <div className="bg-black border border-gray-800 rounded-xl p-4">
                  <div className="text-sm text-gray-200 font-semibold">Token QR (texto)</div>
                  <div className="text-xs text-gray-500 mt-1">
                    En producción esto sería un QR real con token firmado y expiración. Acá lo mostramos como texto para maqueta.
                  </div>

                  <pre className="mt-3 text-xs text-gray-200 bg-gray-950 border border-gray-800 rounded-lg p-3 overflow-auto max-h-48">
{qrToken}
                  </pre>

                  <div className="mt-3 flex gap-2 flex-wrap">
                    <button
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(qrToken);
                          alert("Token copiado al portapapeles.");
                        } catch {
                          alert("No se pudo copiar. Copiá manualmente.");
                        }
                      }}
                      className="text-sm bg-cyan-500 text-black font-semibold px-3 py-2 rounded-lg hover:brightness-110"
                    >
                      Copiar token
                    </button>

                    <button
                      onClick={() => simulateCoordinatorScan(nowHHMM())}
                      className="text-sm bg-gray-800 border border-gray-700 px-3 py-2 rounded-lg hover:bg-gray-700"
                      title="Demo: coordinación escanea ahora"
                    >
                      Demo: scan ahora
                    </button>
                  </div>
                </div>

                <div className="mt-4 text-xs text-gray-500">
                  Recomendación técnica: token JWT firmado por backend con claim {`{driverId, colectaId, date, exp}`}.
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

/** -------------------- REUSABLE UI -------------------- **/
const Field = ({ label, value, onChange, placeholder = "", type = "text" }) => (
  <label className="block">
    <div className="text-xs text-gray-400 mb-1">{label}</div>
    <input
      type={type}
      value={value || ""}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      className="w-full bg-gray-900 text-white border border-gray-700 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-cyan-500"
    />
  </label>
);

const DocPreviewCard = ({ title, hint, doc, onUpload, onRemove }) => {
  const hasDoc = !!doc;
  const isImg = hasDoc && isImageMime(doc.type);

  return (
    <div className="bg-gray-900 border border-gray-800 rounded-xl p-3">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-sm text-gray-200 font-semibold">{title}</div>
          <div className="text-xs text-gray-500">{hint}</div>
        </div>

        {hasDoc ? (
          <button onClick={onRemove} className="text-xs bg-gray-800 hover:bg-gray-700 border border-gray-700 px-2 py-1 rounded-lg" title="Quitar">
            Quitar
          </button>
        ) : null}
      </div>

      <div className="mt-3">
        {hasDoc ? (
          <div className="border border-gray-800 rounded-xl overflow-hidden bg-black">
            {isImg ? (
              <img src={doc.dataUrl} alt={title} className="w-full h-40 object-cover" />
            ) : (
              <div className="p-4">
                <div className="text-sm text-gray-200 font-semibold">📄 {doc.name}</div>
                <div className="text-xs text-gray-500 mt-1">{formatBytes(doc.size)}</div>
                <div className="text-xs text-gray-600 mt-2">(Preview PDF no incluido en esta maqueta)</div>
              </div>
            )}
          </div>
        ) : (
          <div className="border border-dashed border-gray-700 rounded-xl p-4 bg-gray-950">
            <div className="text-sm text-gray-300">Falta cargar</div>
            <div className="text-xs text-gray-600">Subí el archivo para previsualizarlo.</div>
          </div>
        )}
      </div>

      <div className="mt-3 flex gap-2">
        <label className="cursor-pointer bg-cyan-500 text-black font-semibold px-3 py-2 rounded-lg text-sm">
          {hasDoc ? "Reemplazar" : "Cargar"}
          <input
            type="file"
            className="hidden"
            accept={ACCEPTED_DOC_TYPES.join(",")}
            onChange={(e) => onUpload(e.target.files?.[0] || null)}
          />
        </label>
      </div>
    </div>
  );
};

export default Driver;