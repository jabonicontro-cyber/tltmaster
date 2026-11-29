/**
 * A count with its word, singular for exactly one: plural(1, "load") → "1 load", plural(2, "load") → "2 loads",
 * plural(3, "box", "boxes") → "3 boxes". For a quantity with a unit of measure use formatUnitQuantity (src/lib/units.ts).
 */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
