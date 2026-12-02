// Planificador de recorridos, R1: el formulario (PlanningProblem), la
// respuesta (PlanningSolution) y el corrector (SolutionEvaluator). El motor
// que va en el medio es R2 y vive aparte (servicio sin acceso a la base).
// Definición: doc «R1 · Formulario y corrector del planificador».

module.exports = {
  ...require("./schemaCheck"),
  ...require("./rules"),
  ...require("./evaluator"),
  ...require("./problemBuilder"),
};
