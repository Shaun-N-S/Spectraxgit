import { clsx } from "clsx";
import { twMerge } from "tailwind-merge"

export function cn(...inputs) {
  return twMerge(clsx(inputs));
}

// Money is shown in Indian Rupees with Indian digit grouping and two
// decimals, e.g. ₹17,999.00. Non-numeric input shows ₹0.00.
const inrFormatter = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatCurrency(amount) {
  return inrFormatter.format(Number(amount) || 0);
}

// jsPDF's built-in fonts cannot draw "₹" (it prints as "¹"), so PDFs use the
// currency code instead, e.g. INR 17,999.00.
const inrCodeFormatter = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  currencyDisplay: "code",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

// Discount percent of an offer that is enabled and within its dates, else 0.
// Matches how the server prices orders.
export function getActiveOfferPercent(offer, now = new Date()) {
  if (!offer || offer.isActive !== true) return 0;
  if (new Date(offer.startDate) > now || new Date(offer.endDate) < now) return 0;
  return Number(offer.discountPercent) || 0;
}

export function formatCurrencyForPdf(amount) {
  return inrCodeFormatter.format(Number(amount) || 0).replace(/\s/g, " ");
}

// Payment method the server records for an order whose payable amount is ₹0.
export const NO_PAYMENT_REQUIRED = "No Payment Required";

// True when nothing is payable (compared in paise, like the server).
export function isZeroAmount(amount) {
  return Math.round((Number(amount) || 0) * 100) === 0;
}

export function isNoPaymentOrder(order) {
  return order?.paymentMethod === NO_PAYMENT_REQUIRED;
}

// How an order's amount is described to the customer, from its payment state:
// paid, to be collected on delivery (COD not yet paid), or still due.
// No-payment orders are labelled separately ("No payment required").
export function getPaymentAmountLabel(order) {
  if (order?.paymentStatus === "Completed") return "Paid Amount";
  if (order?.paymentMethod === "Cash on Delivery") {
    return "Amount to be collected on delivery";
  }
  return "Amount Due";
}

// The order number shown to customers, e.g. SPX-20261209-000123. Orders placed
// before order numbers existed fall back to a short form of their id.
export function getOrderNumber(order) {
  if (order?.orderNumber) return order.orderNumber;
  const id = String(order?._id || order?.orderId || "");
  return id ? `#${id.slice(-8).toUpperCase()}` : "";
}
