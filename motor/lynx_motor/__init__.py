"""Motor del planificador de recorridos de Lynx (R2).

Recibe un formulario (PlanningProblem v1) y devuelve una respuesta
(PlanningSolution v1). No tiene estado ni acceso a la base: todo lo que
necesita viene en el formulario, y todo lo configurable viene en
`reglas` (que el backend arma desde server/current/planning/config.json).
"""
VERSION = "0.1.0"
NOMBRE = "lynx-motor-pyvrp"
