import { z } from "zod";

/**
 * Lenient string schema: coerces accidental number/boolean inputs to strings,
 * then validates as a non-empty trimmed string.
 */
export function lenientString() {
  return z.preprocess(
    (v) => (typeof v === "number" || typeof v === "boolean" ? String(v) : v),
    z.string().trim().min(1),
  );
}

// Only coerce non-blank strings. Number() also converts false and [] to 0,
// and true and single-element arrays like [1] to 1.
function numericInput(value: unknown): number | string | undefined {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return value;
  return undefined;
}

/**
 * Lenient optional number: treats `null` and blank strings as unset, uses
 * z.coerce for string-to-number conversion, and falls back to undefined on
 * invalid input instead of throwing a validation error.
 */
export function lenientOptionalNumber() {
  return z.preprocess(numericInput, z.coerce.number().optional()).catch(undefined);
}

/**
 * Lenient optional positive number: same as lenientOptionalNumber but requires min(1).
 */
export function lenientOptionalPositiveNumber() {
  return z.preprocess(numericInput, z.coerce.number().min(1).optional()).catch(undefined);
}

/**
 * Lenient optional boolean: coerces common string representations
 * ("true", "True", "1", "yes", "false", "False", "0", "no") to booleans,
 * falls back to undefined on unrecognised input.
 */
export function lenientOptionalBoolean() {
  return z
    .preprocess((v) => {
      if (typeof v === "string") {
        const lower = v.toLowerCase();
        if (["true", "1", "yes"].includes(lower)) return true;
        if (["false", "0", "no"].includes(lower)) return false;
      }
      return v;
    }, z.boolean().optional())
    .catch(undefined);
}
