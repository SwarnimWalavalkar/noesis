/** What a platform or the environment sends, before anything is known about its shape. */
export type Json = null | boolean | number | string | readonly Json[] | JsonObject;
export type JsonObject = { readonly [key: string]: Json };

/** Reads JSON text. Undefined when the text is not JSON. */
export function readJson(text: string): Json | undefined {
  try {
    const value: Json = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

export function isJsonObject(value: Json | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** One field of an object. Undefined when the value is no object or has no such field. */
export const field = (value: Json | undefined, key: string): Json | undefined =>
  isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;

export const isNumber = (value: unknown): value is number => typeof value === "number";

export const asText = (value: Json | undefined): string | undefined =>
  typeof value === "string" ? value : undefined;

export const asNumber = (value: Json | undefined): number | undefined =>
  typeof value === "number" ? value : undefined;

export const asList = (value: Json | undefined): readonly Json[] => (Array.isArray(value) ? value : []);
