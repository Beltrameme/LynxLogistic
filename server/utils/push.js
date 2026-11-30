const express = require("express");
const { pool } = require("../config/database");
const webPush = require("web-push")
const { pushData } = require("./pushData");

webPush.setVapidDetails(
    process.env.VAPID_EMAIL,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
);

// `awaitResult`: por defecto (false) mantiene el comportamiento histórico de
// no esperar la entrega real (dispara y sigue) para no agregarle latencia a
// quien ya llama esto hoy sin mirar el resultado. Con `awaitResult: true`
// (lo usa el claim de colectas) sí espera al proveedor y devuelve si lo
// aceptó de verdad — necesario para no marcar como enviado lo que falló.
const sendWebPush = async (subscription, message, { awaitResult = false } = {}) => {
    if (!subscription) return { ok: false, sent: false, confirmed: false, reason: 'no_subscription' };
    const payload = JSON.stringify({
      notification: {
        type: message.type || 'WEB',
        recipient: message.recipient || '',
        title: message.title || 'Wynflex',
        body: message.body || '',
        data: message.data || {}
      },
    });
    const sendPromise = webPush.sendNotification(subscription, payload);
    if (!awaitResult) {
      sendPromise.catch(error => console.error('Error sending notification:', error));
      return { ok: true, sent: true, confirmed: false };
    }
    try {
      await sendPromise;
      return { ok: true, sent: true, confirmed: true };
    } catch (error) {
      console.error('Error sending notification:', error);
      return { ok: false, sent: false, confirmed: false, error: error?.message ?? String(error) };
    }
};

const sendExpoPush = async (token, message) => {
  if (!token || token.length === 0) return { ok: true, sent: 0 };
  const body = {
    to: token,
    sound: 'default',
    type: message.type || 'APP',
    recipient: message.recipient || '',
    title: message.title || 'Wynflex',
    body: message.body || '',
    data: pushData(message)
  };

  const res = await fetch('https://exp.host/--/api/v2/push/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const txt = await res.text();
    console.error('❌ Expo push error:', txt);
    return { ok: false, error: txt };
  }
  const json = await res.json();
  // Expo devuelve 200 igual aunque el ticket individual haya fallado (token
  // inválido, dispositivo desregistrado, etc.) — eso es un error real del
  // proveedor, no un éxito. Solo se verifica para el caso de un solo token
  // (el de colectas); el envío en lote de legacy/delivery.js sigue igual.
  if (json?.data && !Array.isArray(json.data) && json.data.status === 'error') {
    console.error('❌ Expo push ticket error:', json.data.message ?? json.data);
    return { ok: false, sent: false, error: json.data.message ?? 'expo_ticket_error', result: json };
  }
  return { ok: true, sent: true, result: json };
}


module.exports = {
  sendWebPush,
  sendExpoPush
};