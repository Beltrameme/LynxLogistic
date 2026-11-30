// Importa vehículo y asigna tarifa INICIAL desde "datos choferes.xlsx" (ver
// informe "Sprint Operativo", Parte 1.4). Nunca infiere identidad: matchea
// por nombre completo EXACTO (TRIM + case-insensitive) contra los Drivers
// ya vinculados (driver_data.lightdata_username, con first_name/last_name
// reales — ver importDriverIdentity.js de la sesión anterior). El archivo
// identifica choferes por "Cadete" = nombre completo, no username, así que
// solo se puede aplicar donde ese nombre ya matcheó de forma inequívoca.
//
// Reglas duras:
//   - vehiculo: se actualiza SOLO si hoy está NULL/vacío (no se pisa una
//     corrección manual).
//   - tarifa_id: se asigna SOLO si hoy es NULL ("nunca sobreescribir una
//     tarifa que ya fue modificada manualmente" — dicho explícitamente).
//   - Vehículo -> tarifa inicial (mapeo confirmado, no inventado):
//       MOTO->Moto  AUTO->Auto  UTILITARIO->Utilitario  BICI->Moto
//       LOGISTICA/DEPOSITO/SIN VEHICULO/NO/(vacío) -> sin tarifa
//   - Nombres del Excel sin match exacto contra un Driver ya vinculado:
//     se reportan, nunca se tocan.
//
// dryRun por defecto — pasar --write para persistir.
const path = require("path");
const ExcelJS = require("exceljs");

const VEHICULO_TO_TARIFF = {
  MOTO: "Moto",
  AUTO: "Auto",
  UTILITARIO: "Utilitario",
  BICI: "Moto",
  LOGISTICA: null,
  DEPOSITO: null,
  "SIN VEHICULO": null,
  NO: null,
};

function normalizeName(v) {
  return String(v || "").trim().toLowerCase().replace(/\s+/g, " ");
}

async function readChoferesFile(filePath) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  const sheet = wb.worksheets[0];
  const rows = [];
  sheet.eachRow((row, num) => {
    if (num === 1) return;
    const v = row.values;
    const cadete = v[1] ? String(v[1]).trim() : null;
    const vehiculoRaw = v[13] ? String(v[13]).trim() : null;
    if (cadete) rows.push({ cadete, vehiculo: vehiculoRaw });
  });
  return rows;
}

async function importDriverVehiculoTarifa(pool, { filePath, write = false } = {}) {
  const rows = await readChoferesFile(filePath);

  const drivers = await pool.query(
    `SELECT dd.id AS driver_id, dd.vehiculo, dd.tarifa_id, u.first_name, u.last_name
       FROM public.driver_data dd
       JOIN public.users u ON u.id = dd.user_id
      WHERE dd.lightdata_username IS NOT NULL`
  );
  const driverByFullName = new Map();
  for (const d of drivers.rows) {
    const full = normalizeName(`${d.first_name} ${d.last_name}`);
    driverByFullName.set(full, d);
  }

  const tariffs = await pool.query(`SELECT id, name FROM public.tariffs WHERE type = 'DRIVER'`);
  const tariffIdByName = new Map(tariffs.rows.map((t) => [t.name, t.id]));

  const report = {
    totalRows: rows.length,
    vehiculoUpdated: [],
    vehiculoSkippedAlreadySet: [],
    tarifaAssigned: [],
    tarifaSkippedAlreadySet: [],
    noTarifaForVehiculo: [],
    unmatched: [],
    write,
  };

  for (const r of rows) {
    const norm = normalizeName(r.cadete);
    const driver = driverByFullName.get(norm);
    if (!driver) {
      report.unmatched.push({ cadete: r.cadete, vehiculo: r.vehiculo });
      continue;
    }

    // --- vehiculo: solo si hoy está vacío ---
    const vehiculoIsEmpty = !driver.vehiculo || String(driver.vehiculo).trim() === "";
    if (r.vehiculo && vehiculoIsEmpty) {
      if (write) {
        await pool.query(`UPDATE public.driver_data SET vehiculo = $2, updated_at = NOW() WHERE id = $1`, [driver.driver_id, r.vehiculo]);
      }
      report.vehiculoUpdated.push({ driverId: driver.driver_id, cadete: r.cadete, vehiculo: r.vehiculo });
    } else if (r.vehiculo && !vehiculoIsEmpty) {
      report.vehiculoSkippedAlreadySet.push({ driverId: driver.driver_id, cadete: r.cadete, existing: driver.vehiculo, fromFile: r.vehiculo });
    }

    // --- tarifa_id: solo si hoy es NULL ---
    if (driver.tarifa_id !== null) {
      report.tarifaSkippedAlreadySet.push({ driverId: driver.driver_id, cadete: r.cadete, existingTarifaId: driver.tarifa_id });
      continue;
    }
    const vehiculoKey = r.vehiculo ? r.vehiculo.toUpperCase() : null;
    const tariffName = vehiculoKey ? VEHICULO_TO_TARIFF[vehiculoKey] : undefined;
    if (tariffName === undefined) {
      // Vehiculo del archivo con un valor no contemplado en el mapeo — se
      // reporta en vez de asumir "sin tarifa" silenciosamente.
      report.noTarifaForVehiculo.push({ driverId: driver.driver_id, cadete: r.cadete, vehiculo: r.vehiculo, reason: "VEHICULO_NO_MAPEADO" });
      continue;
    }
    if (tariffName === null) {
      report.noTarifaForVehiculo.push({ driverId: driver.driver_id, cadete: r.cadete, vehiculo: r.vehiculo, reason: "REGLA_SIN_TARIFA" });
      continue;
    }
    const tariffId = tariffIdByName.get(tariffName);
    if (!tariffId) {
      report.noTarifaForVehiculo.push({ driverId: driver.driver_id, cadete: r.cadete, vehiculo: r.vehiculo, reason: `TARIFA_${tariffName}_NO_EXISTE` });
      continue;
    }
    if (write) {
      await pool.query(`UPDATE public.driver_data SET tarifa_id = $2, updated_at = NOW() WHERE id = $1`, [driver.driver_id, tariffId]);
    }
    report.tarifaAssigned.push({ driverId: driver.driver_id, cadete: r.cadete, vehiculo: r.vehiculo, tariffName, tariffId });
  }

  return report;
}

if (require.main === module) {
  require("dotenv").config();
  const { pool } = require("../../config/database");
  const write = process.argv.includes("--write");
  const filePath = process.argv.find((a) => a.endsWith(".xlsx")) || path.join(process.env.USERPROFILE || "", "Downloads", "datos choferes.xlsx");
  importDriverVehiculoTarifa(pool, { filePath, write })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!write) console.error("ℹ️  DRY RUN — nada se escribió. Pasar --write para persistir.");
    })
    .catch((err) => {
      console.error("❌ Error en importDriverVehiculoTarifa:", err);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}

module.exports = { importDriverVehiculoTarifa, VEHICULO_TO_TARIFF, readChoferesFile };
