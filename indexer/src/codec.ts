/**
 * State as text, for a row. JSON has no bigint and no Map, and the fold's state is full of both
 * (token ids, block numbers, metadata), so each is written as a one-key object and read back as
 * what it was. Keys come out in the order the fold made them, so the same state is the same text -
 * which is how a stored row is checked against the store (readmodel.ts reconcile).
 */
export function encode(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? { $n: v.toString() } : v instanceof Map ? { $m: [...v] } : v));
}

export function decode<T>(text: string): T {
  return JSON.parse(text, (_key, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.length === 1 && keys[0] === "$n" && typeof v.$n === "string") return BigInt(v.$n);
      if (keys.length === 1 && keys[0] === "$m" && Array.isArray(v.$m)) return new Map(v.$m);
    }
    return v;
  }) as T;
}
