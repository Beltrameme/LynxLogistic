

const STATUS_MAP = {
    to_be_agreed: "A convenir",
    pending: "Pendiente",
    handling: "En preparación",
    ready_to_ship: "Listo para enviar",
    shipped: "En camino",
    delivered: "Entregado",
    not_delivered: "No entregado",
    not_verified: "No verificado",
    cancelled: "Cancelado",
    closed: "Cerrado",
    error: "Error",
    active: "Activo",
    not_specified: "Sin especificar",
    stale_ready_to_ship: "Listo para enviar (sin movimiento)",
    stale_shipped: "En camino (sin movimiento)",
};

const SUBSTATUS_MAP = {
    receiver_absent: "Destinatario ausente",
    rescheduled_by_meli: "Reprogramado por Mercado Libre",
    refunded: "Reembolsado",
    address_mismatch: "Direccion Equivocada",
    not_visited: "No Visitado",
    cost_exceeded: "Costo excedido",
    under_review: "En revisión",
    reviewed: "Revisado",
    fraudulent: "Fraudulento",
    waiting_for_payment: "Esperando pago del envío",
    shipment_paid: "Envío pagado",
    creating_route: "Ruta creada",
    manufacturing: "En fabricación",
    buffered: "Etiqueta diferida",
    creating_shipping_order: "Creando orden de envío",

    // handling
    regenerating: "Regenerando etiqueta",
    waiting_for_label_generation: "Esperando etiqueta",
    invoice_pending: "Factura pendiente",
    waiting_for_return_confirmation: "Esperando confirmación de devolución",
    return_confirmed: "Devolución confirmada",
    agency_unavailable: "Agencia no disponible",

    // ready_to_ship
    ready_to_print: "Lista para imprimir",
    printed: "Etiqueta impresa",
    in_pickup_list: "En lista de retiro",
    ready_for_pkl_creation: "Lista para armar retiro",
    ready_for_pickup: "Lista para retirar",
    ready_for_dropoff: "Lista para despachar",
    picked_up: "Retirado",
    stale: "Sin movimiento",
    dropped_off: "Despachado en punto",
    delayed: "Demorado",
    claimed_me: "Reclamado por el comprador",
    waiting_for_last_mile_authorization: "Esperando autorización de última milla",
    rejected_in_hub: "Rechazado en centro",
    in_transit: "En tránsito",
    in_warehouse: "En depósito",
    ready_to_pack: "Listo para embalar",
    in_hub: "En centro de distribución",
    measures_ready: "Medidas y peso listos",
    waiting_for_carrier_authorization: "Esperando autorización del transportista",
    authorized_by_carrier: "Autorizado por el transportista",
    in_packing_list: "En lista de empaque",
    in_plp: "En PLP",
    on_hold: "En espera",
    packed: "Embalado",
    on_route_to_pickup: "En camino al retiro",
    picking_up: "Retirando",
    shipping_order_initialized: "Orden de envío iniciada",
    looking_for_driver: "Buscando conductor",

    // shipped
    waiting_for_withdrawal: "Esperando retiro",
    contact_with_carrier_required: "Contactar al transportista",
    reclaimed: "Reclamado",
    not_localized: "No localizado",
    forwarded_to_third: "Derivado a un tercero",
    soon_deliver: "Próximo a entregar",
    refused_delivery: "Entrega rechazada",
    bad_address: "Dirección incorrecta",
    changed_address: "Dirección modificada",
    negative_feedback: "Feedback negativo del comprador",
    need_review: "Requiere revisión",
    operator_intervention: "Requiere intervención del operador",
    retained: "Retenido",
    out_for_delivery: "En reparto",
    delivery_failed: "Entrega fallida",
    waiting_for_confirmation: "Esperando confirmación",
    at_the_door: "En la puerta del comprador",
    buyer_edt_limit_stale: "Plazo del comprador vencido",
    delivery_blocked: "Entrega bloqueada",
    awaiting_tax_documentation: "Esperando documentación impositiva",
    dangerous_area: "Zona peligrosa",
    buyer_rescheduled: "Reprogramado por el comprador",
    failover: "Derivado a otro operador",
    at_customs: "En aduana",
    delayed_at_customs: "Demorado en aduana",
    left_customs: "Salió de aduana",
    missing_sender_payment: "Falta pago del remitente",
    missing_sender_documentation: "Falta documentación del remitente",
    missing_recipient_documentation: "Falta documentación del destinatario",
    missing_recipient_payment: "Falta pago del destinatario",
    import_taxes_paid: "Impuestos de importación pagados",

    // delivered
    damaged: "Dañado",
    fulfilled_feedback: "Confirmado por el comprador",
    no_action_taken: "Sin reclamo del comprador",
    double_refund: "Doble reembolso",
    inferred: "Entrega inferida",

    // not_delivered
    returning_to_sender: "Devolviendo al vendedor",
    to_review: "Envío cerrado",
    destroyed: "Destruido",
    cancelled_measurement_exceeded: "Cancelado por exceder medidas",
    returned_to_hub: "Devuelto al centro",
    returned_to_agency: "Devuelto a la agencia",
    picked_up_for_return: "Retirado para devolución",
    returning_to_warehouse: "Devolviendo al depósito",
    returning_to_hub: "Devolviendo al centro",
    soon_to_be_returned: "Próximo a devolverse",
    return_failed: "Devolución fallida",
    in_storage: "En almacenamiento",
    pending_recovery: "Recupero pendiente",
    rejected_damaged: "Rechazado por daños",
    refunded_by_delay: "Reembolsado por demora",
    delayed_to_hub: "Demorado hacia el centro",
    shipment_stopped: "Envío detenido",
    stolen: "Robado",
    returned: "Devuelto",
    confiscated: "Confiscado",
    lost: "Paquete perdido",
    recovered: "Recuperado",
    returned_to_warehouse: "Devuelto al depósito",
    not_recovered: "No recuperado",
    detained_at_customs: "Retenido en aduana",
    detained_at_origin: "Retenido en origen",
    unclaimed: "No reclamado por el vendedor",
    import_tax_rejected: "Impuesto de importación rechazado",
    import_tax_expired: "Impuesto de importación vencido",
    rider_not_found: "Repartidor no encontrado",

    // cancelled
    label_expired: "Etiqueta vencida",
    cancelled_manually: "Cancelado manualmente",
    return_expired: "Devolución vencida",
    return_session_expired: "Sesión de devolución vencida",
    unfulfillable: "No cumplible",
    closed_by_user: "Cerrado por cambio de tipo de envío",
    pack_splitted: "Paquete dividido",
    shipped_outside_me: "Enviado fuera de Mercado Envíos",
    shipped_outside_me_trusted: "Enviado fuera de Mercado Envíos (vendedor confiable)",
    inferred_shipped: "Envío inferido",
    service_unavailable: "Servicio no disponible",
    dismissed: "Descartado",
    time_expired: "Plazo vencido",
    pack_partially_cancelled: "Paquete parcialmente cancelado",
    rejected_manually: "Rechazado manualmente",
    closed_store: "Tienda cerrada",
    out_of_range: "Fuera de alcance",
};

const warned = new Set();

const humanize = (s) => {
  const t = s.replace(/_/g, " ");
  return t.charAt(0).toUpperCase() + t.slice(1);
};

// ML manda null cuando no hay substatus (en alguna doc aparece el string "null").
function rawSubstatus(sub) {
  if (typeof sub !== "string") return null;
  const t = sub.trim();
  return t && t !== "null" ? t : null;
}

function mapStatus(status) {
  return STATUS_MAP[status] ?? status;
}

function mapSubstatus(status, sub) {
  const raw = rawSubstatus(sub);
  if (!raw) return null;
  if (SUBSTATUS_MAP[raw]) return SUBSTATUS_MAP[raw];
  if (!warned.has(raw)) {
    warned.add(raw);
    console.warn(`[ml] substatus sin mapear: "${raw}" (status "${status}"). Agregarlo en SUBSTATUS_MAP de utils/ml/statusMap.js`);
  }
  return humanize(raw);
}

module.exports = { mapStatus, mapSubstatus, rawSubstatus, STATUS_MAP, SUBSTATUS_MAP };