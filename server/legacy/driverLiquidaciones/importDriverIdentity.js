// Importa identidad de Drivers desde el cruce LightData <-> endpoint
// (Excel: username/firstname/lastname) — ver informe "Liquidaciones ->
// Choferes". Nunca inventa datos: aplica un filtro de calidad EXPLÍCITO y
// documentado (nunca heurístico/fuzzy) antes de escribir nada.
//
// Filtro de calidad (2 reglas, ambas auditables):
//   1. Un mismo par (firstname, lastname) repetido en MÁS DE UN username
//      distinto -> los usernames de ese grupo quedan TODOS pendientes (la
//      repetición es evidencia de que el proceso que generó el cruce
//      falló para esos usernames, no de que sean la misma persona).
//   2. firstname o lastname contiene una palabra de una lista explícita de
//      términos operativos/no-persona ("deposito", "espera", "flex"), o
//      contiene una palabra inmediatamente repetida (ej. "la plata la",
//      "moto flex moto") -> pendiente.
// Cualquier fila sin username tampoco puede procesarse (no hay con qué
// vincular) -> pendiente.
//
// Para los usernames que PASAN el filtro:
//   - Si ya existe un driver_data con ese lightdata_username (case-
//     insensitive): actualiza first_name/last_name del usuario vinculado
//     SOLO si hoy están vacíos o son el placeholder "NECESITA_IDENTIDAD"
//     (nunca pisa un nombre real ya cargado — si difiere, se reporta como
//     conflicto y no se toca).
//   - Si no existe ningún driver_data con ese username Y el username
//     aparece en legacy.envios.cadete (hay envíos reales esta
//     auditoría): CREA un Driver nuevo (public.users rol=DRIVER +
//     driver_data con lightdata_username), first_name/last_name tal cual
//     confirma el archivo.
//   - Si no existe y el username NO tiene envíos reales en legacy.envios:
//     se reporta pero no se crea nada (no hay evidencia de actividad real
//     para justificar un alta).
//
// dryRun: true por defecto acá cuando se ejecuta directo — hay que pasar
// --write explícito para persistir.
const path = require("path");
const ExcelJS = require("exceljs");
const bcrypt = require("bcryptjs");

const DENYLIST_WORDS = ["deposito", "espera", "flex"];

// Cualquier palabra repetida DENTRO del mismo campo (no solo adyacente):
// "la plata la" repite "la" en las posiciones 0 y 2, no 0-1 — un check
// solo-adyacente no lo detecta.
function hasRepeatedWord(text) {
  const words = String(text || "").toLowerCase().trim().split(/\s+/).filter(Boolean);
  const seen = new Set();
  for (const w of words) {
    if (seen.has(w)) return true;
    seen.add(w);
  }
  return false;
}

function hasDenylistWord(text) {
  const lower = String(text || "").toLowerCase();
  return DENYLIST_WORDS.some((w) => lower.includes(w));
}

async function readIdentityFile(filePath) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const sheet = wb.worksheets[0];
  const rows = [];
  sheet.eachRow((row, num) => {
    if (num === 1) return;
    const v = row.values;
    rows.push({
      row: num,
      username: v[1] ? String(v[1]).trim() : null,
      firstname: v[2] ? String(v[2]).trim() : "",
      lastname: v[3] ? String(v[3]).trim() : "",
    });
  });
  return rows;
}

// Clasifica las filas en confirmed/pending, aplicando EXCLUSIVAMENTE las
// reglas documentadas arriba. Puro — no toca la DB.
function classifyRows(rows) {
  const pending = [];
  const candidateConfirmed = [];

  for (const r of rows) {
    if (!r.username) {
      pending.push({ ...r, pendingReason: "SIN_USERNAME" });
      continue;
    }
    candidateConfirmed.push(r);
  }

  // Regla 1: nombre repetido en >1 username.
  const byName = new Map();
  for (const r of candidateConfirmed) {
    const key = `${r.firstname.toLowerCase()}|${r.lastname.toLowerCase()}`;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(r);
  }
  const dupUsernames = new Set();
  for (const [, group] of byName) {
    if (group.length > 1) {
      for (const r of group) dupUsernames.add(r.username);
    }
  }

  const confirmed = [];
  for (const r of candidateConfirmed) {
    if (dupUsernames.has(r.username)) {
      pending.push({ ...r, pendingReason: "NOMBRE_REPETIDO_EN_OTRO_USERNAME" });
      continue;
    }
    if (hasDenylistWord(r.firstname) || hasDenylistWord(r.lastname)) {
      pending.push({ ...r, pendingReason: "PALABRA_NO_PERSONA" });
      continue;
    }
    if (hasRepeatedWord(r.firstname) || hasRepeatedWord(r.lastname)) {
      pending.push({ ...r, pendingReason: "PALABRA_REPETIDA_SOSPECHOSA" });
      continue;
    }
    confirmed.push(r);
  }

  return { confirmed, pending };
}

async function importDriverIdentity(pool, { filePath, write = false } = {}) {
  const rows = await readIdentityFile(filePath);
  const { confirmed, pending } = classifyRows(rows);

  const report = {
    totalRows: rows.length,
    confirmedCount: confirmed.length,
    pendingCount: pending.length,
    pending: pending.map((p) => ({ username: p.username, firstname: p.firstname, lastname: p.lastname, reason: p.pendingReason })),
    updated: [],
    created: [],
    createdSkippedNoEnvios: [],
    conflicts: [],
    write,
  };

  for (const r of confirmed) {
    const normUsername = r.username.trim().toLowerCase();

    const existingDriver = await pool.query(
      `SELECT dd.id AS driver_id, dd.user_id, dd.lightdata_username, u.first_name, u.last_name
         FROM public.driver_data dd
         JOIN public.users u ON u.id = dd.user_id
        WHERE lower(btrim(dd.lightdata_username)) = $1`,
      [normUsername]
    );

    if (existingDriver.rows.length > 0) {
      const d = existingDriver.rows[0];
      const isEmptyOrPlaceholder = (v) => !v || String(v).trim() === "" || String(v).trim().toUpperCase() === "NECESITA_IDENTIDAD";
      if (isEmptyOrPlaceholder(d.first_name) && isEmptyOrPlaceholder(d.last_name)) {
        if (write) {
          await pool.query(`UPDATE public.users SET first_name = $2, last_name = $3, updated_at = NOW() WHERE id = $1`, [d.user_id, r.firstname, r.lastname]);
        }
        report.updated.push({ username: r.username, driverId: d.driver_id, userId: d.user_id, firstname: r.firstname, lastname: r.lastname });
      } else if (d.first_name === r.firstname && d.last_name === r.lastname) {
        // ya coincide, nada que hacer
      } else {
        report.conflicts.push({
          type: "identity_already_set_differs",
          username: r.username,
          driverId: d.driver_id,
          existing: { first_name: d.first_name, last_name: d.last_name },
          fromFile: { firstname: r.firstname, lastname: r.lastname },
        });
      }
      continue;
    }

    // No existe Driver con este username todavía -> crear SOLO si hay
    // evidencia de actividad real (envíos con ese cadete).
    const enviosCount = await pool.query(
      `SELECT COUNT(*)::int AS c FROM legacy.envios WHERE lower(btrim(cadete)) = $1`,
      [normUsername]
    );
    if (enviosCount.rows[0].c === 0) {
      report.createdSkippedNoEnvios.push({ username: r.username, firstname: r.firstname, lastname: r.lastname });
      continue;
    }

    if (write) {
      const hash = await bcrypt.hash(`import-${Date.now()}-${Math.random()}`, 4);
      const loginUsername = `driver_${normUsername}`.slice(0, 100);
      const email = `${loginUsername}@lynx.import`;
      const u = await pool.query(
        `INSERT INTO public.users (username, first_name, last_name, email, password, rol)
         VALUES ($1,$2,$3,$4,$5,'DRIVER') RETURNING id`,
        [loginUsername, r.firstname, r.lastname, email, hash]
      );
      const userId = u.rows[0].id;
      const d = await pool.query(
        `INSERT INTO public.driver_data (user_id, lightdata_username) VALUES ($1,$2) RETURNING id`,
        [userId, r.username]
      );
      report.created.push({ username: r.username, userId, driverId: d.rows[0].id, firstname: r.firstname, lastname: r.lastname, envios: enviosCount.rows[0].c });
    } else {
      report.created.push({ username: r.username, firstname: r.firstname, lastname: r.lastname, envios: enviosCount.rows[0].c, dryRun: true });
    }
  }

  return report;
}

if (require.main === module) {
  require("dotenv").config();
  const { pool } = require("../../config/database");
  const write = process.argv.includes("--write");
  const filePath = process.argv.find((a) => a.endsWith(".xlsx")) || path.join(process.env.USERPROFILE || "", "Downloads", "lightdata_driver_identity.xlsx");
  importDriverIdentity(pool, { filePath, write })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!write) console.error("ℹ️  DRY RUN — nada se escribió. Pasar --write para persistir.");
    })
    .catch((err) => {
      console.error("❌ Error en importDriverIdentity:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

module.exports = { importDriverIdentity, classifyRows, readIdentityFile, hasDenylistWord, hasRepeatedWord };
