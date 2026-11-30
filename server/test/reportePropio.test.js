// Reportes operativos (auditoría de permisos 19-nov-2026, RUT-07): quien
// creó un reporte no lo aprueba; rechazarlo (retirarlo) sí. Sin base: el
// repositorio va con dobles.
const test = require("node:test");
const assert = require("node:assert/strict");

const repository = require("../legacy/operationalReports/operationalReports.repository");
const service = require("../legacy/operationalReports/operationalReports.service");

test("aprobar un reporte propio se rechaza antes de tocar nada", async () => {
  const orig = repository.fetchReportById;
  repository.fetchReportById = async () => ({ id: 9, status: "PENDIENTE", requested_by: "17", report_type: "PRECIO_MANUAL", manual_price: 100 });
  try {
    assert.deepEqual(await service.approveReport({ reportId: 9, actorId: 17 }), { ok: false, error: "OWN_REPORT" });
  } finally {
    repository.fetchReportById = orig;
  }
});
