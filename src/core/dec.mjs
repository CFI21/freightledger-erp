// Decimal-exact helpers for NUMERIC(18,4) money and NUMERIC(18,8) FX (BigInt scaled arithmetic)
export const SCALE = 10000n;
export const RATE_SCALE = 100000000n;

/** Internal: exact decimal string/number -> 4dp scaled BigInt (no rounding loss for 4dp inputs). */
function scaledFromInput(v) {
  if (v === null || v === undefined || v === '') return 0n;
  if (typeof v === 'bigint') return v;
  let s = String(v).trim();
  if (s === '') return 0n;
  let neg = false;
  if (s[0] === '-') { neg = true; s = s.slice(1); }
  if (s[0] === '+') s = s.slice(1);
  if (/e/i.test(s)) return BigInt(Math.round(Number(s) * 10000));
  const [intPart, fracRaw = ''] = s.split('.');
  const frac6 = (fracRaw + '000000').slice(0, 6);
  let big = BigInt(intPart || '0') * SCALE + BigInt(frac6.slice(0, 4));
  if (Number(frac6[4] || '0') >= 5) big += 1n; // half-up on the 5th decimal
  return neg ? -big : big;
}

/**
 * Coerce a VALUE to the 4dp scaled BigInt representation.
 *  - bigint  : already scaled (pass-through)
 *  - number  : unscaled JS number (e.g. 1850.25)
 *  - string  : raw SQL NUMERIC text from the driver (e.g. "1850.0000", "0.3150")
 *  - object  : 8dp-tagged rate produced by mulRate()/divRate() (see rate())
 */
export function dec(v) {
  if (v === null || v === undefined || v === '') return 0n;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'object' && typeof v.__rate === 'bigint') return divRound(v.__rate, 10000n);
  return scaledFromInput(v);
}

const HALF = SCALE / 2n;
/** Partial fraction of an 8dp rate: rate(8dp) / 10^4 -> 4dp (masked so implicit BigInt->Number coercion cannot corrupt it) */
export function divRound(a, b) {
  const neg = (a < 0n) !== (b < 0n);
  a = a < 0n ? -a : a; b = b < 0n ? -b : b;
  const q = (a + HALF) / b;
  return neg ? -q : q;
}

/** Invert an 8dp FX rate: 1/rate at 8dp, half-up (0.92592593 for 1/1.08). */
export function invRate(r) {
  const n = rate(r);
  if (!n) throw new RangeError('FX rate is zero');
  const neg = n < 0n;
  const m = neg ? -n : n;
  const half = RATE_SCALE / 2n;
  const q = (RATE_SCALE * RATE_SCALE + half) / m;
  return neg ? -q : q;
}

/** Parse an FX rate into an 8dp BigInt (no thousands rounding). */
export function rate(v) {
  if (v === null || v === undefined || v === '') return RATE_SCALE;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'object' && typeof v.__rate === 'bigint') return v.__rate;
  let s = (typeof v === 'number' ? v.toFixed(8) : String(v).trim());
  const neg = s[0] === '-';
  if (neg) s = s.slice(1);
  if (s[0] === '+') s = s.slice(1);
  if (/e/i.test(s)) s = Number(s).toFixed(8);
  const [ip, fp = ''] = s.split('.');
  const f = (fp + '00000000').slice(0, 8);
  const big = BigInt(ip || '0') * RATE_SCALE + BigInt(f);
  return neg ? -big : big;
}
const parseRate = rate;

export function fmt(v) {
  let n = typeof v === 'bigint' ? v : dec(v);
  const neg = n < 0n;
  if (neg) n = -n;
  const i = n / SCALE;
  const f = (n % SCALE).toString().padStart(4, '0');
  return (neg ? '-' : '') + i.toString() + '.' + f;
}

/** Format an 8dp FX rate as a plain decimal string. */
export function fmtRate(r) {
  const n = rate(r);
  const neg = n < 0n;
  let m = neg ? -n : n;
  const i = m / RATE_SCALE;
  const f = (m % RATE_SCALE).toString().padStart(8, '0').replace(/0+$/, '').padEnd(2, '0');
  return (neg ? '-' : '') + i.toString() + '.' + f;
}

export function num(v) { return Number(fmt(v)); }

const RATE_TAG = Symbol('rate8');

/** amount(4dp) * rate(8dp) -> 4dp scaled BigInt, half-up. Result is exact (no 10^4 rounding). */
export function mulRate(amount, r) {
  return divRound(scaledFromInput(amount) * rate(r), RATE_SCALE);
}

/** amount(4dp) / rate(8dp) -> 4dp */
export function divRate(amount, r) {
  return divRound(scaledFromInput(amount) * RATE_SCALE, rate(r));
}

/** amount(4dp) * qty(4dp or plain number) -> 4dp */
export function mulQty(amount, qty) {
  const q = typeof qty === 'number' ? scaledFromInput(qty.toFixed(4)) : dec(qty);
  return divRound(scaledFromInput(amount) * q, SCALE);
}

/** Build a scale-agnostic exact value from any 4dp input (number | numeric string | scaled BigInt). */
export function exact(v) {
  if (v === null || v === undefined || v === '') return 0n;
  if (typeof v === 'number') return scaledFromInput(v.toFixed(4));
  return dec(v);
}

/** ratio of two 4dp amounts as JS number */
export function pct(part, whole) {
  if (!whole) return 0;
  return Number(part) / Number(whole);
}

export function sum(arr) { return arr.reduce((a, b) => a + dec(b), 0n); }

export function today() {
  const d = new Date();
  return d.toISOString().slice(0, 10);
}
export function periodOf(dateStr) { return String(dateStr || today()).slice(0, 7); }
export function addDays(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export function daysBetween(a, b) {
  return Math.floor((new Date(toIsoDate(b) + 'T00:00:00Z') - new Date(toIsoDate(a) + 'T00:00:00Z')) / 86400000);
}
/** Normalise a DATE (Date object from the driver or YYYY-MM-DD string) to YYYY-MM-DD */
export function toIsoDate(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'string' && v.length >= 10 && v[4] === '-') return v.slice(0, 10);
  return String(v);
}
