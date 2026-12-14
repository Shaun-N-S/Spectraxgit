const Counter = require("../models/counterSchema");

const ORDER_NUMBER_PREFIX = "SPX";
const SEQUENCE_DIGITS = 6;
// India Standard Time is UTC+05:30 all year (no daylight saving).
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

// "YYYYMMDD" for the given instant, in IST.
const istDateKey = (date = new Date()) => {
  const ist = new Date(new Date(date).getTime() + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const day = String(ist.getUTCDate()).padStart(2, "0");
  return `${year}${month}${day}`;
};

const counterKey = (dateKey) => `order-${dateKey}`;

// e.g. SPX-20261209-000123. Sequences past 999999 keep growing rather than
// wrapping, so numbers stay unique.
const formatOrderNumber = (dateKey, seq) =>
  `${ORDER_NUMBER_PREFIX}-${dateKey}-${String(seq).padStart(SEQUENCE_DIGITS, "0")}`;

// Next value of a named sequence. The $inc is atomic, so concurrent callers
// always get distinct values. Two callers creating the same new counter at the
// same moment can make one upsert fail with a duplicate key; that one retries
// and then increments the counter the other created.
const nextSequence = async (key) => {
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      const counter = await Counter.findOneAndUpdate(
        { _id: key },
        { $inc: { seq: 1 } },
        { upsert: true, new: true },
      );
      return counter.seq;
    } catch (error) {
      if (error.code !== 11000 || attempt >= MAX_ATTEMPTS) throw error;
    }
  }
};

// A new unique, human-readable order number for an order placed at `date`.
// Uniqueness comes from the per-day counter (and is enforced by the unique
// index on Order.orderNumber), not from the timestamp.
const generateOrderNumber = async (date = new Date()) => {
  const dateKey = istDateKey(date);
  const seq = await nextSequence(counterKey(dateKey));
  return formatOrderNumber(dateKey, seq);
};

module.exports = {
  generateOrderNumber,
  formatOrderNumber,
  istDateKey,
  counterKey,
  ORDER_NUMBER_PREFIX,
};
