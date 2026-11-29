// Mini adaptador describe/it/expect sobre Deno.test (sin dependencias externas).
let prefix = "";
export function describe(name: string, fn: () => void) {
  const prev = prefix;
  prefix = `${prev}${name} › `;
  fn();
  prefix = prev;
}
export function it(name: string, fn: () => void | Promise<void>) {
  Deno.test(prefix + name, fn);
}
export function expect(actual: any) {
  const fail = (msg: string) => { throw new Error(`${msg} (valor: ${JSON.stringify(actual)})`); };
  return {
    toBe: (v: unknown) => actual === v || fail(`se esperaba ${JSON.stringify(v)}`),
    toBeGreaterThan: (v: number) => actual > v || fail(`se esperaba > ${v}`),
    toBeLessThan: (v: number) => actual < v || fail(`se esperaba < ${v}`),
    toBeCloseTo: (v: number, digits = 2) =>
      Math.abs(actual - v) < 10 ** -digits / 2 || fail(`se esperaba ≈ ${v}`),
  };
}
