const money = (n: unknown) => {
  if (typeof n === "string" && /^\d+(?:\.\d+)?$/.test(n.trim())) n = Number(n);
  return typeof n === "number" && Number.isFinite(n) && n >= 0
    ? Math.round(n * 100)
    : null;
};
// SAP returns the same withholding in the header and in the rows. Never sum both.
export function withholdingPaise(doc: Record<string, unknown>) {
  const header = money(doc.WTAmount);
  const rows = doc.WithholdingTaxDataCollection;
  if (doc.WTAmount != null && header == null) return null;
  if (rows != null && !Array.isArray(rows)) return null;
  if (!Array.isArray(rows) || !rows.length) return header ?? 0;
  let sum = 0;
  for (const row of rows) {
    const value = money(row?.WTAmount);
    if (value === null) return null;
    sum += value;
  }
  return header != null && header !== sum ? null : sum;
}
export function sapAmounts(doc: Record<string, unknown>) {
  const total = money(doc.DocTotal);
  const tds = withholdingPaise(doc);
  const gross = money(doc.U_DCTL);
  if (total == null || tds == null || (doc.U_DCTL != null && gross == null))
    return null;
  if (gross && gross !== total + tds && gross !== total) return null;
  const invoice = gross || total + tds;
  if (invoice < tds) return null;
  return { gross: invoice / 100, net: (invoice - tds) / 100, tds: tds / 100 };
}
