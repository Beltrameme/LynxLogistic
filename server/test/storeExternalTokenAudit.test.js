// Fase 0.5-D ("LYNX — Master Plan: External API 2.0"): auditoría acotada de
// generar/revocar el External Token de una Store (store.js). HTTP real
// contra verifyToken + el router de store.js, mismo patrón que
// authProfiles.test.js (admin_data.db_access=true para un ADMIN real, descartable).
const test = require("node:test");
const assert = require("node:assert/strict");

require("dotenv").config();
const crypto = require("crypto");
const express = require("express");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/database");
const { verifyToken } = require("../auth/middleware");
const storeRoutes = require("../current/seller/store");

let dbAvailable = true;
let server;
let baseUrl;

test.before(async () => {
  try {
    await pool.query("SELECT 1");
  } catch {
    dbAvailable = false;
    return;
  }
  const app = express();
  app.use(express.json());
  app.use("/v2/store", verifyToken, storeRoutes);
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) server.close();
  if (dbAvailable) await pool.end();
});

function sign(payload) {
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: "5m" });
}

// requireAdminPermit("db_access") exige una fila en admin_data con
// db_access=true para ESE user_id (no alcanza con rol=ADMIN) -- mismo
// patrón que authProfiles.test.js.
async function withAdminDbAccess(fn) {
  const username = `test-tokenaudit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const { rows } = await pool.query(
    `INSERT INTO public.users (username, email, password, rol) VALUES ($1, $2, 'x', 'ADMIN') RETURNING id`,
    [username, `${username}@test.local`]
  );
  const userId = rows[0].id;
  await pool.query(
    `INSERT INTO public.admin_data (user_id, db_access) VALUES ($1, true)`,
    [userId]
  );
  try {
    return await fn(userId);
  } finally {
    await pool.query(`DELETE FROM public.admin_data WHERE user_id = $1`, [userId]);
    await pool.query(`DELETE FROM public.users WHERE id = $1`, [userId]);
  }
}

async function crearStoreBasica() {
  const { rows } = await pool.query(
    `INSERT INTO public.store_data (nombre_fantasia, direccion, codigo_postal, active)
     VALUES ($1,'Dirección de prueba 123','1001',true) RETURNING id`,
    [`Store Audit Test ${Date.now()}-${Math.random()}`]
  );
  return rows[0].id;
}

test("Fase 0.5-D / auditoría: generar el token externo deja una fila 'generate' con el actor correcto", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  await withAdminDbAccess(async (adminId) => {
    const token = sign({ id: adminId, rol: "ADMIN" });
    const storeId = await crearStoreBasica();
    t.after(async () => {
      await pool.query(`DELETE FROM public.store_external_token_audit WHERE store_id = $1`, [storeId]);
      await pool.query(`DELETE FROM public.store_data WHERE id = $1`, [storeId]);
    });

    const res = await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);

    const { rows } = await pool.query(
      `SELECT action, actor FROM public.store_external_token_audit WHERE store_id = $1 ORDER BY id`,
      [storeId]
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, "generate");
    assert.equal(rows[0].actor, `user:${adminId}`);
  });
});

test("Fase 0.5-D / auditoría: revocar el token externo deja una fila 'revoke'", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  await withAdminDbAccess(async (adminId) => {
    const token = sign({ id: adminId, rol: "ADMIN" });
    const storeId = await crearStoreBasica();
    t.after(async () => {
      await pool.query(`DELETE FROM public.store_external_token_audit WHERE store_id = $1`, [storeId]);
      await pool.query(`DELETE FROM public.store_data WHERE id = $1`, [storeId]);
    });

    await pool.query(`UPDATE public.store_data SET external_token = 'algo' WHERE id = $1`, [storeId]);

    const res = await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);

    const { rows } = await pool.query(
      `SELECT action, actor FROM public.store_external_token_audit WHERE store_id = $1 ORDER BY id`,
      [storeId]
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, "revoke");
    assert.equal(rows[0].actor, `user:${adminId}`);
  });
});

test("Fase 0.5-D / auditoría: revocar una Store sin token (nada cambia) no deja ninguna fila", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  await withAdminDbAccess(async (adminId) => {
    const token = sign({ id: adminId, rol: "ADMIN" });
    const storeId = await crearStoreBasica(); // sin external_token seteado
    t.after(async () => {
      await pool.query(`DELETE FROM public.store_external_token_audit WHERE store_id = $1`, [storeId]);
      await pool.query(`DELETE FROM public.store_data WHERE id = $1`, [storeId]);
    });

    const res = await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200, "el endpoint sigue respondiendo 200 igual que siempre (no se cambia ese contrato)");

    const { rows } = await pool.query(`SELECT 1 FROM public.store_external_token_audit WHERE store_id = $1`, [storeId]);
    assert.equal(rows.length, 0, "revocar un token que ya era NULL no debe generar ruido en la auditoría");
  });
});

test("Fase 0.5-D / auditoría: consultar el token (GET) no deja ninguna fila -- solo generar/revocar son acciones auditadas", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  await withAdminDbAccess(async (adminId) => {
    const token = sign({ id: adminId, rol: "ADMIN" });
    const storeId = await crearStoreBasica();
    // Fase 7.2: GET reporta "existe" únicamente a partir del hash -- un
    // texto plano legacy por sí solo ya no cuenta como credencial viva.
    await pool.query(`UPDATE public.store_data SET external_token_hash = 'algo' WHERE id = $1`, [storeId]);
    t.after(async () => {
      await pool.query(`DELETE FROM public.store_external_token_audit WHERE store_id = $1`, [storeId]);
      await pool.query(`DELETE FROM public.store_data WHERE id = $1`, [storeId]);
    });

    const res = await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);

    const { rows } = await pool.query(`SELECT 1 FROM public.store_external_token_audit WHERE store_id = $1`, [storeId]);
    assert.equal(rows.length, 0);
  });
});

// =========================================================================
// Fase 7.2 (hardening de Store Tokens) -- POST/GET/DELETE sobre el nuevo
// esquema de hash. No repite la certificación de autenticación en sí (ver
// storeTokenHashMigration.test.js) -- esto es específicamente el contrato
// HTTP de administración.
// =========================================================================

test("Fase 7.2 / generar: nunca persiste el token en texto plano, solo su hash", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  await withAdminDbAccess(async (adminId) => {
    const token = sign({ id: adminId, rol: "ADMIN" });
    const storeId = await crearStoreBasica();
    t.after(async () => {
      await pool.query(`DELETE FROM public.store_external_token_audit WHERE store_id = $1`, [storeId]);
      await pool.query(`DELETE FROM public.store_data WHERE id = $1`, [storeId]);
    });

    const res = await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const json = await res.json();
    assert.equal(res.status, 200);
    assert.ok(json.token, "el valor completo SÍ viaja en la respuesta de generación -- es el único momento en que se muestra");

    const row = await pool.query(`SELECT external_token, external_token_hash FROM public.store_data WHERE id = $1`, [storeId]);
    assert.equal(row.rows[0].external_token, null, "nunca se guarda en texto plano un token nuevo");
    assert.equal(row.rows[0].external_token_hash, crypto.createHash("sha256").update(json.token, "utf8").digest("hex"));
  });
});

// Fase 7.2 (simplificación definitiva, 11-nov): sin fallback legacy, "existe"
// depende ÚNICAMENTE del hash -- un external_token de texto plano suelto
// (sin hash) ya no es una credencial viva, así que GET debe reportarlo
// como "no existe", no como "existe pero sin migrar" (ese concepto se
// retiró junto con el fallback).
test("Fase 7.2 / consultar metadatos (GET): refleja únicamente el hash, nunca el valor", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  await withAdminDbAccess(async (adminId) => {
    const token = sign({ id: adminId, rol: "ADMIN" });
    const storeId = await crearStoreBasica();
    t.after(async () => {
      await pool.query(`DELETE FROM public.store_external_token_audit WHERE store_id = $1`, [storeId]);
      await pool.query(`DELETE FROM public.store_data WHERE id = $1`, [storeId]);
    });

    const sinToken = await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(sinToken.status, 404);

    // Un resto de texto plano legacy, SIN hash, ya no autentica -- y GET
    // debe ser honesto sobre eso: sigue siendo 404, no "existe".
    await pool.query(`UPDATE public.store_data SET external_token = 'legacy-plano-inerte' WHERE id = $1`, [storeId]);
    const soloLegacyRes = await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(soloLegacyRes.status, 404, "un texto plano legacy sin hash no es una credencial viva");

    // Con hash: existe, y el valor nunca viaja.
    await pool.query(`UPDATE public.store_data SET external_token_hash = 'cualquier-hash' WHERE id = $1`, [storeId]);
    const conHashRes = await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, { headers: { Authorization: `Bearer ${token}` } });
    const conHashJson = await conHashRes.json();
    assert.equal(conHashRes.status, 200);
    assert.equal(conHashJson.exists, true);
    assert.equal(conHashJson.token, undefined, "el valor nunca viaja en este endpoint");
  });
});

test("Fase 7.2 / revocar: limpia AMBAS columnas -- nunca queda un hash vivo después de revocar el texto plano (o viceversa)", async (t) => {
  if (!dbAvailable) return t.skip("DB no disponible");

  await withAdminDbAccess(async (adminId) => {
    const token = sign({ id: adminId, rol: "ADMIN" });
    const storeId = await crearStoreBasica();
    t.after(async () => {
      await pool.query(`DELETE FROM public.store_external_token_audit WHERE store_id = $1`, [storeId]);
      await pool.query(`DELETE FROM public.store_data WHERE id = $1`, [storeId]);
    });

    // Caso realista de una Store ya migrada: solo hash, sin texto plano.
    await pool.query(`UPDATE public.store_data SET external_token = NULL, external_token_hash = 'hash-vigente' WHERE id = $1`, [storeId]);

    const res = await fetch(`${baseUrl}/v2/store/${storeId}/external-token`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);

    const row = await pool.query(`SELECT external_token, external_token_hash FROM public.store_data WHERE id = $1`, [storeId]);
    assert.equal(row.rows[0].external_token, null);
    assert.equal(row.rows[0].external_token_hash, null, "revocar una Store migrada tiene que limpiar el hash -- si no, el fallback legacy la reactivaría");

    const audit = await pool.query(`SELECT action FROM public.store_external_token_audit WHERE store_id = $1`, [storeId]);
    assert.deepEqual(audit.rows.map((r) => r.action), ["revoke"]);
  });
});
