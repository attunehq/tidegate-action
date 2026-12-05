// Narrowing for JSON from other services: their answers are `unknown` until read through these.

export type JsonObject = Readonly<Record<string, unknown>>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringField(object: JsonObject, key: string): string | null {
  const value = object[key];
  return typeof value === "string" ? value : null;
}

export function numberField(object: JsonObject, key: string): number | null {
  const value = object[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function booleanField(object: JsonObject, key: string): boolean | null {
  const value = object[key];
  return typeof value === "boolean" ? value : null;
}

export function stringArrayField(object: JsonObject, key: string): readonly string[] | null {
  const value = object[key];
  if (!Array.isArray(value)) return null;
  const strings: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    strings.push(item);
  }
  return strings;
}

/** A string-to-string map, or null if any value isn't a string. */
export function stringRecordField(
  object: JsonObject,
  key: string,
): Readonly<Record<string, string>> | null {
  const value = object[key];
  if (!isObject(value)) return null;
  const record: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== "string") return null;
    record[k] = v;
  }
  return record;
}
