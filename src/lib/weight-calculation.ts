export const WEIGHT_CALCULATION_FIELD = "weightCalculation";

// Only collapse two renderings of the same equation on the same source.
// Equivalent decimal precision and kg/tonne conversions share one key.
export function weightEquation(value: string) {
  const parts = ["Gross Weight", "Tare Weight", "Printed Net Weight"].map(
    (label) => {
      const part = value
        .split(";")
        .find((s) => s.trim().startsWith(label + ":"));
      return part
        ?.split(":")[1]
        ?.trim()
        .match(/^(\d+(?:,\d{3})*(?:\.\d+)?)\s*\(?(kg|mt|to|t)?\)?$/i);
    },
  );
  if (parts.some((p) => !p)) return null;
  return parts
    .map(
      (p) =>
        Number(p![1].replaceAll(",", "")) /
        (p![2]?.toLowerCase() === "kg" ? 1000 : 1),
    )
    .join("/");
}
