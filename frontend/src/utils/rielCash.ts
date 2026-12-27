// The riel a customer hands over for a price: whole 100-riel notes, rounded down; a total under one note takes that
// one note. The till's cash button and the public shop both call this, so the shop never quotes another figure.
// No imports on purpose: the public shop loads it and must not load the money-core chunk.

const RIEL_NOTE = 100

export function rielCashDue(khr: number): number {
  if (!Number.isFinite(khr) || khr <= 0) return 0
  return (Math.floor(khr / RIEL_NOTE + 1e-9) || 1) * RIEL_NOTE
}

/** A dollar price in riel cash at the shop's rate. The saved riel price of a product is not read: the till ignores it. */
export function rielForUsd(usd: number, rate: number): number {
  return rielCashDue(Math.round(usd * 100) * rate / 100)
}
