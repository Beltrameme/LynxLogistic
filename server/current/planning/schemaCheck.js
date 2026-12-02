// Validador mínimo de JSON Schema para los dos esquemas del planificador.
//
// Cubre solo lo que usan schema/*.json: type (incluido "integer" y listas
// con "null"), const, enum, required, properties, additionalProperties,
// items, minItems, minimum, maximum, minLength y pattern. Sin dependencias:
// el motor (Python) valida contra los mismos archivos con su librería.

const problemSchema = require("./schema/planning-problem.v1.json");
const solutionSchema = require("./schema/planning-solution.v1.json");

function typeOk(t, v) {
  switch (t) {
    case "null": return v === null;
    case "string": return typeof v === "string";
    case "number": return typeof v === "number" && Number.isFinite(v);
    case "integer": return Number.isInteger(v);
    case "boolean": return typeof v === "boolean";
    case "array": return Array.isArray(v);
    case "object": return v !== null && typeof v === "object" && !Array.isArray(v);
    default: throw new Error(`schemaCheck: tipo no soportado ${t}`);
  }
}

function check(schema, v, path, errors) {
  if (schema.const !== undefined && v !== schema.const) errors.push(`${path}: debe ser ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(v)) errors.push(`${path}: ${JSON.stringify(v)} no es uno de ${schema.enum.join(", ")}`);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeOk(t, v))) { errors.push(`${path}: se esperaba ${types.join(" o ")}`); return; }
  }
  if (typeof v === "number") {
    if (schema.minimum !== undefined && v < schema.minimum) errors.push(`${path}: menor que ${schema.minimum}`);
    if (schema.maximum !== undefined && v > schema.maximum) errors.push(`${path}: mayor que ${schema.maximum}`);
  }
  if (typeof v === "string") {
    if (schema.minLength !== undefined && v.length < schema.minLength) errors.push(`${path}: vacío`);
    if (schema.pattern && !new RegExp(schema.pattern).test(v)) errors.push(`${path}: formato inválido (${v})`);
  }
  if (Array.isArray(v)) {
    if (schema.minItems !== undefined && v.length < schema.minItems) errors.push(`${path}: necesita al menos ${schema.minItems}`);
    if (schema.items) v.forEach((x, i) => check(schema.items, x, `${path}[${i}]`, errors));
  } else if (v !== null && typeof v === "object") {
    for (const k of schema.required || []) if (!(k in v)) errors.push(`${path}.${k}: falta`);
    const props = schema.properties || {};
    for (const [k, x] of Object.entries(v)) {
      if (props[k]) check(props[k], x, `${path}.${k}`, errors);
      else if (schema.additionalProperties === false) errors.push(`${path}.${k}: campo no permitido`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object") check(schema.additionalProperties, x, `${path}.${k}`, errors);
    }
  }
}

function validate(schema, value) {
  const errors = [];
  check(schema, value, "$", errors);
  return { valid: errors.length === 0, errors };
}

module.exports = {
  problemSchema,
  solutionSchema,
  validateProblem: (p) => validate(problemSchema, p),
  validateSolution: (s) => validate(solutionSchema, s),
  validate,
};
