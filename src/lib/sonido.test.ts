// El sonido de Turbo · En vivo: un solo AudioContext y el estado real (si el
// navegador lo deja sonar o hace falta un toque).
type Sonido = typeof import("./sonido");

// AudioContext falso: arranca como lo deja el navegador (`permitido`) y
// resume() lo habilita solo si ya se puede.
let permitido: boolean;
let creados: number;
let osciladores: number;
class ContextoFalso {
  state = permitido ? "running" : "suspended";
  currentTime = 0;
  destination = {};
  constructor() { creados++; }
  resume = jest.fn(async () => { if (permitido) this.state = "running"; });
  createOscillator() { osciladores++; return { type: "", frequency: { value: 0, setValueAtTime: jest.fn() }, connect: jest.fn(), start: jest.fn(), stop: jest.fn() }; }
  createGain() { return { gain: { value: 0 }, connect: jest.fn() }; }
}

// El módulo guarda su contexto: uno nuevo por prueba.
const cargar = (): Sonido => { let m: Sonido | undefined; jest.isolateModules(() => { m = require("./sonido"); }); return m as Sonido; };

beforeEach(() => { permitido = true; creados = 0; osciladores = 0; (window as any).AudioContext = ContextoFalso; });
afterEach(() => { delete (window as any).AudioContext; });

test("un solo contexto para todos los avisos", () => {
  const s = cargar();
  expect(s.bip()).toBe("listo");
  expect(s.bip()).toBe("listo");
  expect(s.estadoSonido()).toBe("listo");
  expect(creados).toBe(1);
  expect(osciladores).toBe(2);
});

test("bloqueado hasta el toque: no suena ni encola, y lo dice; con el toque, suena", async () => {
  permitido = false;
  const s = cargar();
  expect(s.estadoSonido()).toBe("bloqueado");
  expect(s.bip()).toBe("bloqueado");
  expect(osciladores).toBe(0);
  expect(await s.desbloquearSonido()).toBe("bloqueado");
  permitido = true; // el usuario tocó la página
  expect(await s.desbloquearSonido()).toBe("listo");
  expect(s.bip()).toBe("listo");
  expect(osciladores).toBe(1);
  expect(creados).toBe(1);
});

test("sin AudioContext en el navegador", async () => {
  delete (window as any).AudioContext;
  const s = cargar();
  expect(s.bip()).toBe("sin-soporte");
  expect(await s.desbloquearSonido()).toBe("sin-soporte");
});

export {};
