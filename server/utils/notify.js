const { pool } = require("../config/database");
const {sendExpoPush,sendWebPush} = require('../utils/push')

// Un teléfono que no abrió la app con sesión en PUSH_INACTIVE_DAYS días deja
// de recibir push. La app vuelve a registrar el token (y eso actualiza
// updated_at) cada vez que entra a la pantalla principal; los APK viejos no
// avisan al cerrar sesión, así que esto corta el teléfono que nadie usa.
// 0 lo desactiva.
const PUSH_INACTIVE_DAYS = (() => {
    const n = Number.parseInt(process.env.PUSH_INACTIVE_DAYS ?? "7", 10);
    return Number.isFinite(n) && n >= 0 ? n : 7;
})();
const ACTIVE_PUSH_TOKEN = PUSH_INACTIVE_DAYS > 0
    ? `push_token IS NOT NULL AND updated_at > NOW() - make_interval(days => ${PUSH_INACTIVE_DAYS})`
    : `push_token IS NOT NULL`;

// `outcome` ({ delivered, error }) deja en el log qué pasó con el envío: el
// registro se escribe aunque el proveedor lo haya rechazado o el usuario no
// tenga token, así que SIN esto una fila en notification_log no prueba que el
// aviso haya llegado. delivered = el proveedor lo aceptó (con awaitDelivery)
// o se despachó (sin él); NULL = sin dato (filas viejas y los demás avisos).
// Si las columnas todavía no existen (migración sin aplicar) cae al INSERT de
// siempre en vez de perder la fila.
const logNotification = async (recipient, recipientUserId, message, outcome = null) => {
    let client;
    try {
        client = await pool.connect();
        const params = [
            message?.data?.deliveryId ?? null,
            message?.type ?? null,
            recipient,
            recipientUserId ?? null,
            message?.title ?? null,
            message?.body ?? null,
            message?.data ? JSON.stringify(message.data) : null,
        ];
        if (outcome) {
            try {
                await client.query(
                    `INSERT INTO public.notification_log (delivery_id, type, recipient, recipient_user_id, title, body, data, delivered, delivery_error)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                    [...params, outcome.delivered ?? null, outcome.error ? String(outcome.error).slice(0, 500) : null]
                );
                return;
            } catch (error) {
                if (error?.code !== '42703') throw error; // undefined_column
            }
        }
        await client.query(
            `INSERT INTO public.notification_log (delivery_id, type, recipient, recipient_user_id, title, body, data)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            params
        );
    } catch (error) {
        console.error('logNotification error:', error);
    } finally {
        client?.release?.();
    }
}

const NotifyAll = async (message) => {
    let client;
    try {

        client = await pool.connect();
        const webpush = await client.query(
            `SELECT web_push_subscription FROM public.devices WHERE web_push_subscription IS NOT NULL`
        );
        const WebToken = webpush.rows;
        const apppush = await client.query(
            `SELECT push_token FROM public.devices WHERE ${ACTIVE_PUSH_TOKEN}`
        );

        const AppToken = apppush.rows;

        await Promise.all(
            WebToken.map((sub) => sendWebPush(sub.web_push_subscription, message))
        );

        await Promise.all(
            AppToken.map((expo) => sendExpoPush(expo.push_token,message))
        );

        await logNotification('ALL', null, message);
    } catch (error) {
        console.error('NotifyAll error:', error);
    }
    finally{
        client?.release?.();
    }
}

const NotifyWeb = async (message) => {
    let client;
    try {

        client = await pool.connect();
        const webpush = await client.query(
            `SELECT web_push_subscription FROM public.devices WHERE web_push_subscription IS NOT NULL`
        );
        const WebToken = webpush.rows;

        await Promise.all(
            WebToken.map((sub) => sendWebPush(sub.web_push_subscription, message))
        );

        await logNotification('WEB', null, message);
    } catch (error) {
        console.error('NotifyWeb error:', error);
    }
    finally{
        client?.release?.();
    }
}

const NotifyApp = async (message) => {
    let client;
    try {

        client = await pool.connect();
        const apppush = await client.query(
            `SELECT push_token FROM public.devices WHERE ${ACTIVE_PUSH_TOKEN}`
        );

        const AppToken = apppush.rows;

        await Promise.all(
            AppToken.map((expo) => sendExpoPush(expo.push_token,message))
        );

        await logNotification('APP', null, message);
    } catch (error) {
        console.error('NotifyApp error:', error);
    }
    finally{
        client?.release?.();
    }
}

// `options.awaitDelivery` (default false): por defecto se preserva el
// comportamiento y el timing de siempre (no espera la entrega real del web
// push, y nadie inspecciona el retorno). El claim de colectas lo activa para
// saber, antes de marcar driver_notified_at, si el proveedor aceptó el envío
// de verdad — ver notifyDrivers() en templateService.js. El valor de retorno
// es nuevo y aditivo: ningún consumidor existente lo mira, así que agregarlo
// no les cambia nada.
const NotifyUser = async (userId, message, options = {}) => {
    // log:false = no va a notification_log (el chat guarda sus mensajes aparte).
    const { awaitDelivery = false, log = true } = options;
    let client;
    const result = { ok: false, expo: null, web: null, reason: null };
    try {

        client = await pool.connect();
        const webpush = await client.query(
            // jsonb_typeof: un JSON null ('null'::jsonb) no es NULL de SQL y pasaba
            // por "tiene suscripción web" sin tenerla.
            `SELECT web_push_subscription FROM public.devices WHERE jsonb_typeof(web_push_subscription) = 'object' AND user_id=$1`,
            [userId]
        );
        const WebToken = webpush.rows[0]
        const apppush = await client.query(
            `SELECT push_token FROM public.devices WHERE ${ACTIVE_PUSH_TOKEN} AND user_id = $1`,
            [userId]
        );

        const AppToken = apppush.rows[0];

        if (!WebToken && !AppToken) {
            result.reason = 'no_token';
        } else {
            if (WebToken) result.web = await sendWebPush(WebToken.web_push_subscription, message, { awaitResult: awaitDelivery });
            if (AppToken) result.expo = await sendExpoPush(AppToken.push_token, message);
            result.ok = Boolean(result.web?.ok || result.expo?.ok);
            if (!result.ok) result.reason = result.expo?.error ?? result.web?.error ?? result.web?.reason ?? 'provider_rejected';
        }

        await logNotification('USER', userId, message, { delivered: result.ok, error: result.reason });
    } catch (error) {
        console.error('NotifyUser error:', error);
        result.ok = false;
        result.reason = error?.message ?? 'exception';
    }
    finally{
        client?.release?.();
    }
    return result;
}

const NotifyStoreSellers = async (storeId, message) => {
    let client;
    try {
        client = await pool.connect();
        const sellerDevices = await client.query(
            `SELECT d.user_id FROM public.seller_has_stores shs
             INNER JOIN public.seller_data sd ON sd.id = shs.seller_id
             INNER JOIN public.devices d ON sd.user_id = d.user_id
             WHERE shs.store_id = $1
             GROUP BY d.user_id`,
            [storeId]
        );
        const sellerIds = sellerDevices.rows;
        client.release();
        client = null;
        await Promise.all(sellerIds.map((seller) => NotifyUser(seller.user_id, message)));
    } catch (error) {
        console.error('NotifyStoreSellers error:', error);
    }
    finally{
        client?.release?.();
    }
}

const NotifyAllAdmins = async (message) => {
    let client;
    try {
        client = await pool.connect();
        const adminDevices = await client.query(
            `SELECT d.user_id FROM public.admin_data ad
             INNER JOIN public.devices d ON ad.user_id = d.user_id
             GROUP BY d.user_id`
        );
        const adminIds = adminDevices.rows;
        client.release();
        client = null;
        await Promise.all(adminIds.map((admin) => NotifyUser(admin.user_id, message)));
    } catch (error) {
        console.error('NotifyAllAdmins error:', error);
    }
    finally{
        client?.release?.();
    }
}

// Sprint Operativo: notificaciones segmentadas por perfil (admin_data.profile)
// en vez de "todos los admins" — hoy solo la usan Turbo (COORDINADOR +
// ADMIN_TOTAL) y Reportes Operativos pendientes (LIQUIDACIONES +
// ADMIN_TOTAL). NotifyAllAdmins() se deja intacta para los demás avisos
// (incidencias de delivery.js, rondas de confirmación de routes.js) — el
// rediseño completo de notificaciones queda para más adelante.
//
// Auditoría de permisos 19-nov-2026 (avisos por perfil): además del perfil, le
// llega a quien tiene por un rol el permiso que corresponde (`permissions`, o
// uno que lo incluya), y solo a usuarios y fichas activos. Lo heredado de las
// casillas no cuenta acá: ensancharía el aviso a todos los que tienen la casilla.
async function adminRecipients(db, profiles, permissions = []) {
    // Lazy: permissions.js carga roles.js, que no hace falta para mandar avisos.
    const { CATALOG, withImplied } = require("../auth/permissions");
    const keys = permissions.length
        ? CATALOG.map((p) => p.key).filter((k) => withImplied([k]).some((x) => permissions.includes(x)))
        : [];
    const { rows } = await db.query(
        `SELECT DISTINCT d.user_id
           FROM public.devices d
           JOIN public.users u ON u.id = d.user_id AND u.active IS NOT FALSE AND u.rol = 'ADMIN'
           JOIN public.admin_data ad ON ad.user_id = u.id AND ad.active IS NOT FALSE
          WHERE ad.profile = ANY($1::text[])
             OR (cardinality($2::text[]) > 0 AND EXISTS (
                  SELECT 1 FROM public.access_user_roles ur
                    JOIN public.access_role_permissions rp ON rp.role_id = ur.role_id
                   WHERE ur.user_id = u.id AND rp.permission = ANY($2::text[])))`,
        [profiles, keys]
    );
    return rows.map((r) => Number(r.user_id));
}

const NotifyAdminsByProfile = async (profiles, message, { permissions = [] } = {}) => {
    let client;
    try {
        client = await pool.connect();
        const adminIds = await adminRecipients(client, profiles, permissions);
        client.release();
        client = null;
        await Promise.all(adminIds.map((userId) => NotifyUser(userId, message)));
    } catch (error) {
        console.error('NotifyAdminsByProfile error:', error);
    }
    finally{
        client?.release?.();
    }
}

module.exports = {
    NotifyAll,
    NotifyApp,
    NotifyUser,
    NotifyWeb,
    NotifyStoreSellers,
    NotifyAllAdmins,
    NotifyAdminsByProfile,
    adminRecipients
}
