"use strict";
// Phase 1 foundation: quantities in integer base units, money in integer centavos.
// Existing piece products retain scale 1. Measured products use g, mL or mm.
const units = Object.freeze({pc:1,kg:1000,g:1,L:1000,mL:1,m:1000,mm:1});
function toBase(quantity, unit) {
  if (!Object.hasOwn(units,unit) || typeof quantity !== "number" || !Number.isFinite(quantity) || quantity < 0) throw new Error("Invalid quantity or unit");
  const raw=quantity*units[unit], rounded=Math.round(raw);
  if (!Number.isSafeInteger(rounded) || rounded>1000000000 || Math.abs(raw-rounded)>1e-7) throw new Error("Quantity exceeds supported precision or range");
  return rounded;
}
function lineCents(priceCents, baseQty, basePerUnit) {
  if (![priceCents,baseQty,basePerUnit].every(Number.isSafeInteger) || priceCents<0 || baseQty<0 || basePerUnit<=0) throw new Error("Invalid price or quantity");
  const denominator=BigInt(basePerUnit);
  const result=(BigInt(priceCents)*BigInt(baseQty)*2n+denominator)/(2n*denominator);
  if(result>BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Amount exceeds supported range");
  return Number(result);
}
// Allocate refund rounding cumulatively so full refunds equal original line total.
function refundCents(totalCents, originalBaseQty, priorBaseQty, refundBaseQty) {
  if (![totalCents,originalBaseQty,priorBaseQty,refundBaseQty].every(Number.isSafeInteger) || totalCents<0 || originalBaseQty<=0 || priorBaseQty<0 || refundBaseQty<=0 || priorBaseQty+refundBaseQty>originalBaseQty) throw new Error("Invalid refund quantity");
  return lineCents(totalCents,priorBaseQty+refundBaseQty,originalBaseQty)-lineCents(totalCents,priorBaseQty,originalBaseQty);
}
module.exports={toBase,lineCents,refundCents};
