const express = require("express");
const router = express.Router();
const {pool} = require("../config/database")
const ExcelJS = require("exceljs");
const {allowRoles} = require("../auth/roles")
const { can, canIfAdmin } = require("../auth/permissions");

async function clientMe(req, res) {
  const names = legacyNames(req);
  let client;

  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const q = `
      SELECT
        numero_tracking,
        fecha_colecta,
        fecha_estado,
        nombre_fantasia,
        direccion,
        cp,
        localidad,
        provincia,
        estado,
        cadete,
        total,
        zona,
        precio_cliente,
        metodo_envio,
        nombre_destinatario,
        COALESCE(descuento, '0')::float AS descuento
      FROM legacy.envios
      WHERE
        LOWER(usuario_ml_id) = ANY($1::text[])
        OR LOWER(cod_cliente) = ANY($1::text[])
        OR LOWER(razon_social) = ANY($1::text[])
        OR LOWER(nombre_fantasia) = ANY($1::text[])
    `;

    const result = await client.query(q, [names.map((n) => n.toLowerCase())]);
    const rows = result.rows;

    const totalEnvios = rows.length;
    const montoTotal = rows.reduce((acc, r) => acc + Number(r.precio_cliente || 0), 0);
    const totalDescuento = rows.reduce(
      (acc, r) => acc + (Number(r.precio_cliente || 0) * Number(r.descuento || 0)),
      0
    );
    const netoFinal = montoTotal - totalDescuento;
    const descuentoPromedio = rows.length && montoTotal > 0 ? totalDescuento / montoTotal : 0;

    await client.query("COMMIT");
    client.release();

    return res.json({
      status: "ok",
      result: rows,
      totales: {
        totalEnvios,
        montoTotal,
        netoFinal,
      },
      discount: descuentoPromedio,
    });
  } catch (err) {
    console.error("❌ Error trayendo datos /client/me:", err);
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
      client.release();
    }
    return res.status(500).json({ ok: false, error: err.message });
  }
}

// Lo usan el resumen de Inicio y Totales.
router.get("/admin", can("liquidaciones.gestionar"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const choferResult = await client.query(`
      SELECT 
        cadete AS chofer,
        SUM(precio_chofer::numeric) AS semanal,
        porcentaje_chofer AS "%", 
        SUM(neto_chofer::numeric) AS parcial
      FROM legacy.envios
      WHERE 
        cadete IS NOT NULL
        AND precio_chofer ~ '^\\d+(\\.\\d+)?$'
        AND neto_chofer ~ '^\\d+(\\.\\d+)?$'
        AND porcentaje_chofer ~ '^\\d+(\\.\\d+)?$'
      GROUP BY cadete, porcentaje_chofer
    `);

    const clienteResult = await client.query(`
      SELECT 
        nombre_fantasia AS cliente,
        SUM(precio_cliente::numeric) AS semanal,
        descuento AS "%", 
        ROUND(SUM(precio_cliente::numeric) * (1 - descuento::numeric), 2) AS parcial
      FROM legacy.envios
      WHERE 
        nombre_fantasia IS NOT NULL
        AND precio_cliente ~ '^\\d+(\\.\\d+)?$'
        AND descuento ~ '^\\d+(\\.\\d+)?$'
      GROUP BY nombre_fantasia, descuento
    `);

    await client.query("COMMIT");
    client.release();

    res.json({
      status: 'ok',
      resumen_cadetes: choferResult.rows,
      resumen_clientes: clienteResult.rows
    });

  } catch (err) {
    console.error("❌ Error trayendo resumen:", err);
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
      client.release();
    }
    res.status(500).json({ ok: false, error: err.message });
  }
});

router.post("/driver/porcentaje", can("liquidaciones.gestionar"), async (req, res) => {
  const { username } = req.body;
  try {
    const result = await pool.query(
      "SELECT porcentaje_chofer FROM legacy.users WHERE username = $1 LIMIT 1",
      [username]
    );
    if (result.rows.length > 0 && result.rows[0].porcentaje_chofer != null) {
      res.json({ porcentaje: result.rows[0].porcentaje_chofer });
    } else {
      res.json({ porcentaje: 0 });
    }
  } catch (err) {
    console.error("❌ /driver/porcentaje", err);
    res.status(500).json({ error: "Error en el servidor" });
  }
});

// LEGACY — candidato a eliminación. Confía en el `username` que manda el
// BODY como si fuera la identidad del chofer: cualquier DRIVER autenticado
// puede pasar el username de OTRO chofer y ver sus envíos (nunca se
// verifica contra req.user). Reemplazado por
// GET /v2/drivers/me/legacy-envios (current/driver/drivers.js), que
// resuelve la identidad SIEMPRE desde el JWT vía driver_data.lightdata_username
// (server/legacy/driverLink/) — nunca del body. No se corta acá todavía:
// el frontend (HomeDriver.tsx) sigue llamando a este endpoint hasta migrar
// esa pantalla, y requiere que driver_data.lightdata_username esté
// poblado en el entorno real antes del corte.
async function driverMe(req, res) {
  const names = legacyNames(req);

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT  
        numero_tracking,
        fecha_colecta,
        nombre_fantasia,
        fecha_estado,
        direccion,
        cp,
        estado,
        cadete,
        total,
        zona,
        precio_chofer,
        porcentaje_chofer
      FROM legacy.envios 
      WHERE LOWER(TRIM(cadete)) = ANY($1::text[])`,
      [names.map((n) => n.toLowerCase())]
    );

    await client.query("COMMIT");
    client.release();

    const rows = result.rows;

    const totalEnvios = rows.length;
    const montoTotal = rows.reduce((sum, r) => sum + Number(r.precio_chofer || 0), 0);
    const porcentaje = rows[0]?.porcentaje_chofer ? parseFloat(rows[0].porcentaje_chofer) : 0;
    const netoFinal = montoTotal * (1 - porcentaje);

    return res.json({
      status: 'ok',
      result: rows,
      totales: { totalEnvios, montoTotal, netoFinal },
      discount: porcentaje,
    });

  } catch (err) {
    console.error("❌ Error trayendo datos /driver/me:", err);
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
      client.release();
    }
    return res.status(500).json({ ok: false, error: err.message });
  }
}

// LEGACY — misma nota que POST /driver/me: confía en el username del body.
async function driverPrint(req, res) {
  const names = legacyNames(req);
  const username = names[0] ?? "chofer";
  let client;

  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT  
        numero_tracking,
        fecha_colecta,
        nombre_fantasia,
        direccion,
        cp,
        estado,
        cadete,
        total,
        zona,
        precio_chofer,
        porcentaje_chofer
      FROM legacy.envios 
      WHERE LOWER(TRIM(cadete)) = ANY($1::text[])`,
      [names.map((n) => n.toLowerCase())]
    );

    await client.query("COMMIT");
    client.release();

    const rows = result.rows;

    const totalEnvios = rows.length;
    const montoTotal = rows.reduce((sum, r) => sum + Number(r.precio_chofer || 0), 0);
    const porcentaje = rows[0]?.porcentaje_chofer
      ? parseFloat(rows[0].porcentaje_chofer)
      : 0;
    const netoFinal = montoTotal * (1 - porcentaje);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Envios");

    const pastelHeader = "FFDEF7E5";
    const pastelBody = "FFF0F4F8";
    const dorado = "FFFFC300";
    const blanco = "FFFFFFFF";
    const negro = "FF000000";

    const headers = Object.keys(rows[0] || {});
    const headerRow = sheet.addRow(headers);

    headerRow.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: negro } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: pastelHeader } };
      cell.border = {
        top: { style: "thin" },
        left: { style: "thin" },
        bottom: { style: "thin" },
        right: { style: "thin" },
      };
      cell.alignment = { vertical: "middle", horizontal: "center" };
    });

    rows.forEach((row) => {
      const rowData = headers.map((h) => {
        if (h === "precio_chofer") return Number(row[h]);
        if (h === "porcentaje_chofer") return Number(row[h]);
        return row[h];
      });
      const newRow = sheet.addRow(rowData);
      newRow.eachCell((cell) => {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: pastelBody } };
        cell.font = { color: { argb: negro } };
        cell.border = {
          top: { style: "thin" },
          left: { style: "thin" },
          bottom: { style: "thin" },
          right: { style: "thin" },
        };
        cell.alignment = { vertical: "middle", horizontal: "left" };
      });
    });

    function formatColumnByHeader(sheet, headerText, format) {
      const headerRow = sheet.getRow(1);
      headerRow.eachCell((cell, colNumber) => {
        if (cell.value === headerText) {
          sheet.getColumn(colNumber).eachCell((c, rowNumber) => {
            if (rowNumber > 1 && typeof c.value === "number") {
              c.numFmt = format;
            }
          });
        }
      });
    }
    formatColumnByHeader(sheet, "precio_chofer", '"$"#,##0.00');
    formatColumnByHeader(sheet, "porcentaje_chofer", '0.00"%"');

    sheet.addRow([]);

    const resumen = [
      ["Resumen de Envíos"],
      ["Total de envíos", totalEnvios],
      ["Monto bruto", `$${montoTotal.toFixed(2)}`],
      ["Comisión (%)", `${(porcentaje * 100).toFixed(2)}%`],
      ["Neto final a cobrar", `$${netoFinal.toFixed(2)}`],
    ];

    resumen.forEach(([label, value], index) => {
      const row = sheet.addRow([label, value]);
      row.getCell(1).font = { bold: true, color: { argb: negro } };
      row.getCell(2).font = {
        bold: index === 4,
        color: { argb: index === 4 ? dorado : negro },
      };
      row.eachCell((cell) => {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: blanco } };
        cell.border = {
          top: { style: "thin" },
          left: { style: "thin" },
          bottom: { style: "thin" },
          right: { style: "thin" },
        };
        cell.alignment = { vertical: "middle", horizontal: "left" };
      });
    });

    sheet.columns.forEach((col) => {
      let max = 10;
      col.eachCell?.((cell) => {
        const len = cell.value?.toString().length || 0;
        if (len > max) max = len;
      });
      col.width = max + 2;
    });

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", `attachment; filename=envios_${username}.xlsx`);
    await workbook.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error("❌ Error trayendo datos /driver/print:", err);
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
      client.release();
    }
    return res.status(500).json({ ok: false, error: err.message });
  }
}

router.post("/get_user", can("liquidaciones.gestionar"), async (req, res) => {
  const { username } = req.body;
  let client;

  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT  
        *
      FROM legacy.envios 
      WHERE 
        LOWER(usuario_ml_id) = LOWER($1)
        OR LOWER(cod_cliente) = LOWER($1)
        OR LOWER(razon_social) = LOWER($1)
        OR LOWER(nombre_fantasia) = LOWER($1)
        OR LOWER(cadete) = LOWER($1)`,
      [username]
    );

    await client.query("COMMIT");
    client.release();

    return res.json({
      status: 'ok',
      data: result.rows
    });

  } catch (error) {
    console.error("❌ Error trayendo los datos del usuario", error);
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
      client.release();
    }
    return res.status(500).json({ ok: false, error: error.message });
  }
});

router.post("/get_envios", can("liquidaciones.gestionar"), async (req, res) => {
  const name = req.body.username;

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT  
        numero_tracking,
        fecha_colecta,
        nombre_fantasia,
        direccion,
        cp,
        estado,
        cadete,
        total,
        zona
      FROM legacy.envios 
      WHERE 
        LOWER(usuario_ml_id) = LOWER($1)
        OR LOWER(cod_cliente) = LOWER($1)
        OR LOWER(razon_social) = LOWER($1)
        OR LOWER(nombre_fantasia) = LOWER($1)
        OR LOWER(cadete) = LOWER($1)`,
      [name]
    );

    await client.query("COMMIT");
    client.release();

    const rows = result.rows;

    const totalEnvios = rows.length;
    const montoTotal = rows.reduce((sum, r) => sum + Number(r.precio_chofer || 0), 0);
    const porcentaje = rows[0]?.porcentaje_chofer ? parseFloat(rows[0].porcentaje_chofer) : 0;
    const netoFinal = montoTotal * (1 - porcentaje);

    return res.json({
      status: 'ok',
      result: rows,
      totales: { totalEnvios, montoTotal, netoFinal },
      discount: porcentaje,
    });

  } catch (err) {
    console.error("❌ Error trayendo datos /get_envios:", err);
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
      client.release();
    }
    return res.status(500).json({ ok: false, error: err.message });
  }
});

async function clientPrint(req, res) {
  const names = legacyNames(req);
  const username = names[0] ?? "tienda";
  let client;

  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT  
        numero_tracking,
        fecha_colecta,
        nombre_fantasia,
        direccion,
        cp,
        estado,
        cadete,
        total,
        zona,
        precio_cliente,
        descuento
      FROM legacy.envios 
      WHERE
        LOWER(usuario_ml_id) = ANY($1::text[])
        OR LOWER(cod_cliente) = ANY($1::text[])
        OR LOWER(razon_social) = ANY($1::text[])
        OR LOWER(nombre_fantasia) = ANY($1::text[])`,
      [names.map((n) => n.toLowerCase())]
    );

    await client.query("COMMIT");
    client.release();

    const rows = result.rows;
    if (!rows.length) {
      return res.status(404).json({ ok: false, error: "No se encontraron envíos." });
    }

    const totalEnvios = rows.length;
    const montoTotal = rows.reduce(
      (sum, r) => sum + Number(r.precio_cliente || 0),
      0
    );

    const totalDescuento = rows.reduce(
      (sum, r) => sum + Number(r.precio_cliente || 0) * Number(r.descuento || 0),
      0
    );

    const porcentaje = montoTotal > 0 ? totalDescuento / montoTotal : 0;
    const netoFinal = montoTotal - totalDescuento;

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Envios");

    const pastelHeader = "FFDEF7E5";
    const pastelBody = "FFF0F4F8";
    const dorado = "FFFFC300";
    const blanco = "FFFFFFFF";
    const negro = "FF000000";

    const headers = Object.keys(rows[0]);
    const headerRow = sheet.addRow(headers);
    headerRow.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: negro } };
      cell.fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: pastelHeader },
      };
      cell.border = {
        top: { style: "thin" },
        left: { style: "thin" },
        bottom: { style: "thin" },
        right: { style: "thin" },
      };
      cell.alignment = { vertical: "middle", horizontal: "center" };
    });

    rows.forEach((row) => {
      const rowData = headers.map((h) => {
        if (h === "precio_cliente") return Number(row[h]);
        if (h === "descuento") return Number(row[h]);
        return row[h];
      });
      const newRow = sheet.addRow(rowData);
      newRow.eachCell((cell) => {
        cell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: pastelBody },
        };
        cell.font = { color: { argb: negro } };
        cell.border = {
          top: { style: "thin" },
          left: { style: "thin" },
          bottom: { style: "thin" },
          right: { style: "thin" },
        };
        cell.alignment = { vertical: "middle", horizontal: "left" };
      });
    });

    function formatColumnByHeader(sheet, headerText, format) {
      const headerRow = sheet.getRow(1);
      headerRow.eachCell((cell, colNumber) => {
        if (cell.value === headerText) {
          sheet.getColumn(colNumber).eachCell((c, rowNumber) => {
            if (rowNumber > 1 && typeof c.value === "number") {
              c.numFmt = format;
            }
          });
        }
      });
    }
    formatColumnByHeader(sheet, "precio_cliente", '"$"#,##0.00');
    formatColumnByHeader(sheet, "descuento", '0.00"%"');

    sheet.addRow([]);
    const resumen = [
      ["Resumen de Envíos"],
      ["Total de envíos", totalEnvios],
      ["Monto bruto", `$${montoTotal.toFixed(2)}`],
      ["Comisión (%)", `${(porcentaje * 100).toFixed(2)}%`],
      ["Neto final a cobrar", `$${netoFinal.toFixed(2)}`],
    ];

    resumen.forEach(([label, value], index) => {
      const row = sheet.addRow([label, value]);
      row.getCell(1).font = { bold: true, color: { argb: negro } };
      row.getCell(2).font = {
        bold: index === 4,
        color: { argb: index === 4 ? dorado : negro },
      };
      row.eachCell((cell) => {
        cell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: blanco },
        };
        cell.border = {
          top: { style: "thin" },
          left: { style: "thin" },
          bottom: { style: "thin" },
          right: { style: "thin" },
        };
        cell.alignment = { vertical: "middle", horizontal: "left" };
      });
    });

    sheet.columns.forEach((col) => {
      let max = 10;
      col.eachCell?.((cell) => {
        const len = cell.value?.toString().length || 0;
        if (len > max) max = len;
      });
      col.width = max + 2;
    });

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=envios_${username}.xlsx`
    );
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    console.error("❌ Error trayendo datos /client/print:", err);
    if (client) {
      try { await client.query("ROLLBACK"); } catch {}
      client.release();
    }
    return res.status(500).json({ ok: false, error: err.message });
  }
}

router.get("/admin/print", can("liquidaciones.gestionar"), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const choferResult = await client.query(`
      SELECT 
        cadete AS chofer,
        SUM(precio_chofer::numeric) AS semanal,
        porcentaje_chofer AS "%", 
        SUM(neto_chofer::numeric) AS parcial
      FROM legacy.envios
      WHERE 
        cadete IS NOT NULL
        AND precio_chofer ~ '^\\d+(\\.\\d+)?$'
        AND neto_chofer ~ '^\\d+(\\.\\d+)?$'
        AND porcentaje_chofer ~ '^\\d+(\\.\\d+)?$'
      GROUP BY cadete, porcentaje_chofer
    `);

    const clienteResult = await client.query(`
      SELECT 
        nombre_fantasia AS cliente,
        SUM(precio_cliente::numeric) AS semanal,
        descuento AS "%", 
        ROUND(SUM(precio_cliente::numeric) * (1 - descuento::numeric), 2) AS parcial
      FROM legacy.envios
      WHERE 
        nombre_fantasia IS NOT NULL
        AND precio_cliente ~ '^\\d+(\\.\\d+)?$'
        AND descuento ~ '^\\d+(\\.\\d+)?$'
      GROUP BY nombre_fantasia, descuento
    `);

    await client.query("COMMIT");
    client.release();

    const dataCadetes = choferResult.rows;
    const dataClientes = clienteResult.rows;

    if (!dataCadetes.length && !dataClientes.length) {
      return res.status(404).json({ ok: false, error: "No se encontraron envíos." });
    }

    const workbook = new ExcelJS.Workbook();

    const pastelHeader = "FFDEF7E5";
    const pastelBody = "FFF0F4F8";
    const dorado = "FFFFC300";
    const negro = "FF000000";
    const blanco = "FFFFFFFF";

    function formatColumnByHeader(sheet, headerText, format) {
      const headerRow = sheet.getRow(1);
      headerRow.eachCell((cell, colNumber) => {
        if (cell.value === headerText) {
          sheet.getColumn(colNumber).eachCell((c, rowNumber) => {
            if (rowNumber > 1 && typeof c.value === "number") {
              c.numFmt = format;
            }
          });
        }
      });
    }

    const addSheet = (title, data) => {
      const ws = workbook.addWorksheet(title);
      if (!data.length) return;
      const headers = Object.keys(data[0]);

      const headerRow = ws.addRow(headers);
      headerRow.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: negro } };
        cell.fill = {
          type: "pattern",
          pattern: "solid",
          fgColor: { argb: pastelHeader },
        };
        cell.border = {
          top: { style: "thin" },
          left: { style: "thin" },
          bottom: { style: "thin" },
          right: { style: "thin" },
        };
        cell.alignment = { vertical: "middle", horizontal: "center" };
      });

      data.forEach((row) => {
        const values = headers.map((h) => {
          if (h === "semanal" || h === "parcial" || h === '%') {
            return Number((row[h] || "0").toString().replace(",", "."));
          }
          return row[h];
        });
        const r = ws.addRow(values);
        r.eachCell((cell) => {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: pastelBody } };
          cell.font = { color: { argb: negro } };
          cell.alignment = { vertical: "middle", horizontal: "left" };
          cell.border = {
            top: { style: "thin" },
            left: { style: "thin" },
            bottom: { style: "thin" },
            right: { style: "thin" },
          };
        });
      });

      ws.columns.forEach((col) => {
        let max = 10;
        col.eachCell?.((cell) => {
          const len = cell.value?.toString().length || 0;
          if (len > max) max = len;
        });
        col.width = max + 2;
      });

      ws.views = [{ state: "frozen", ySplit: 1 }];

      const hasSemanal = headers.includes("semanal");
      const hasParcial = headers.includes("parcial");

      if (hasSemanal || hasParcial) {
        const totalSemanal = hasSemanal
          ? data.reduce(
              (acc, r) => acc + Number((r.semanal || "0").toString().replace(",", ".")),
              0
            )
          : null;

        const totalParcial = hasParcial
          ? data.reduce(
              (acc, r) => acc + Number((r.parcial || "0").toString().replace(",", ".")),
              0
            )
          : null;

        const totalsRowValues = headers.map((h) => {
          if (h === "semanal") return totalSemanal?.toFixed(2);
          if (h === "parcial") return totalParcial?.toFixed(2);
          if (h === headers[0]) return "TOTAL";
          return "";
        });

        const totalsRow = ws.addRow(totalsRowValues);
        totalsRow.eachCell((cell, colNumber) => {
          const isNumberCol =
            headers[colNumber - 1] === "semanal" ||
            headers[colNumber - 1] === "parcial";
          cell.font = {
            bold: isNumberCol || colNumber === 1,
            color: { argb: isNumberCol ? dorado : negro },
          };
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: blanco } };
          cell.border = {
            top: { style: "thin" },
            left: { style: "thin" },
            bottom: { style: "thin" },
            right: { style: "thin" },
          };
          cell.alignment = { vertical: "middle", horizontal: isNumberCol ? "right" : "left" };
        });
      }
      if (hasSemanal) formatColumnByHeader(ws, "semanal", '"$"#,##0.00');
      if (hasParcial) formatColumnByHeader(ws, "parcial", '"$"#,##0.00');
      formatColumnByHeader(ws, "%", '0.00"%"');
    };

    addSheet("Cadetes", dataCadetes);
    addSheet("Clientes", dataClientes);

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=total_semanal.xlsx`
    );
    await workbook.xlsx.write(res);
    res.end();

  } catch (err) {
    console.error("❌ Error trayendo resumen:", err);
    try { await client?.query("ROLLBACK"); } catch {}
    client?.release?.();
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Nombres de legacy.envios a consultar. En /v2 los arma el servidor desde la
// sesión (req.legacyNames); en /v1 todavía llegan en el cuerpo, hasta que se
// cierre para chofer y vendedor (decisión del 19-nov-2026, auditoría SEC-02).
function legacyNames(req) {
  if (Array.isArray(req.legacyNames)) return req.legacyNames;
  const u = req.body?.username;
  return u == null || String(u).trim() === "" ? [] : [String(u).trim()];
}

// Chofer: su usuario de LightData y sus alias (driver_legacy_alias).
async function ownDriverNames(req, res, next) {
  try {
    const { rows } = await pool.query(
      `SELECT dd.lightdata_username AS n FROM public.driver_data dd WHERE dd.user_id = $1 AND COALESCE(TRIM(dd.lightdata_username), '') <> ''
       UNION
       SELECT a.lightdata_username FROM public.driver_legacy_alias a JOIN public.driver_data dd ON dd.id = a.driver_id WHERE dd.user_id = $1`,
      [req.user.id]
    );
    req.legacyNames = rows.map((r) => String(r.n).trim()).filter(Boolean);
    next();
  } catch (err) {
    console.error("❌ Error resolviendo los nombres legacy del chofer:", err);
    res.status(500).json({ ok: false, error: "No se pudieron resolver tus envíos" });
  }
}

// Vendedor: el nombre de fantasía de sus tiendas y sus nombres en LightData
// (legacy_store_map). Con store_id, solo esa tienda, si es suya.
async function ownStoreNames(req, res, next) {
  try {
    const storeId = req.body?.store_id ?? req.query?.store_id;
    const params = [req.user.id];
    let filtro = "";
    if (storeId != null && storeId !== "") {
      const n = Number(storeId);
      if (!Number.isInteger(n) || n <= 0) return res.status(400).json({ ok: false, error: "store_id inválido" });
      params.push(n);
      filtro = " AND st.id = $2";
    }
    const { rows: tiendas } = await pool.query(
      `SELECT st.id FROM public.store_data st
         JOIN public.seller_has_stores shs ON shs.store_id = st.id
         JOIN public.seller_data sd ON sd.id = shs.seller_id
        WHERE sd.user_id = $1${filtro}`,
      params
    );
    if (filtro && !tiendas.length) return res.status(403).json({ ok: false, error: "Esa tienda no es tuya" });
    const ids = tiendas.map((t) => Number(t.id));
    const { rows } = await pool.query(
      `SELECT nombre_fantasia AS n FROM public.store_data WHERE id = ANY($1::bigint[]) AND COALESCE(TRIM(nombre_fantasia), '') <> ''
       UNION
       SELECT legacy_nombre_fantasia FROM public.legacy_store_map WHERE store_id = ANY($1::bigint[])`,
      [ids]
    );
    req.legacyNames = rows.map((r) => String(r.n).trim()).filter(Boolean);
    next();
  } catch (err) {
    console.error("❌ Error resolviendo los nombres legacy del vendedor:", err);
    res.status(500).json({ ok: false, error: "No se pudieron resolver tus envíos" });
  }
}

// /v1: el administrador necesita ver o gestionar liquidaciones. Chofer y
// vendedor siguen entrando con el nombre del cuerpo hasta cerrar /v1.
const v1Admin = canIfAdmin("liquidaciones.ver", "liquidaciones.gestionar");
router.post("/client/me", allowRoles("ADMIN", "SELLER"), v1Admin, clientMe);
router.post("/driver/me", allowRoles("ADMIN", "DRIVER"), v1Admin, driverMe);
router.post("/driver/print", allowRoles("ADMIN", "DRIVER"), v1Admin, driverPrint);
router.post("/client/print", allowRoles("ADMIN", "SELLER"), v1Admin, clientPrint);

// /v2/legacy: lo mismo, pero los nombres salen siempre de la sesión.
const me = express.Router();
me.post("/driver/me", allowRoles("DRIVER"), ownDriverNames, driverMe);
me.post("/driver/print", allowRoles("DRIVER"), ownDriverNames, driverPrint);
me.post("/client/me", allowRoles("SELLER"), ownStoreNames, clientMe);
me.post("/client/print", allowRoles("SELLER"), ownStoreNames, clientPrint);

module.exports = router;
module.exports.me = me;