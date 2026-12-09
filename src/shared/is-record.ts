/** A plain object with string keys: not null, not an array. For reading JSON whose shape is not trusted. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
