'use strict';
const roundMoney = (value) => Number(Number(value).toFixed(2));
const calculateSaleTotals = (items, discount = 0, tax = 0) => {
  if (!Array.isArray(items) || items.length === 0) throw Object.assign(new Error('At least one sale item is required'), { statusCode: 400 });
  const d = Number(discount), t = Number(tax);
  if (!Number.isFinite(d) || d < 0) throw Object.assign(new Error('Discount must be a non-negative amount'), { statusCode: 400 });
  if (!Number.isFinite(t) || t < 0) throw Object.assign(new Error('Tax must be a non-negative amount'), { statusCode: 400 });
  const subtotal = roundMoney(items.reduce((sum, item) => {
    const q = Number(item.quantity), p = Number(item.unitPrice);
    if (!Number.isInteger(q) || q <= 0 || !Number.isFinite(p) || p < 0) throw Object.assign(new Error('Sale item quantity or price is invalid'), { statusCode: 400 });
    return sum + q * p;
  }, 0));
  const safeDiscount = roundMoney(d), safeTax = roundMoney(t);
  if (safeDiscount > subtotal) throw Object.assign(new Error('Discount cannot exceed the sale subtotal'), { statusCode: 400 });
  return { subtotal, discount: safeDiscount, tax: safeTax, total: roundMoney(subtotal - safeDiscount + safeTax) };
};
module.exports = { roundMoney, calculateSaleTotals };
