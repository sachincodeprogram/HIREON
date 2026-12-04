// Handoff OTP (pickup / delivery / stop) 4 digit ka hai — bina limit ke koi
// script 10,000 try me sahi OTP nikaal kar bina parcel diye order "delivered"
// mark kar sakta tha (COD me cash bhi rakh le). Har order+OTP par 5 galat try
// ke baad 10 min lock. In-memory: server restart par reset — itna kaafi hai,
// brute force ke liye hazaaron try chahiye.
const MAX_FAILS = 5;
const LOCK_MS   = 10 * 60 * 1000;

// key -> { fails, lockedUntil, at }
const attempts = new Map();

const keyOf = (orderId, kind) => `${orderId}:${kind}`;

// Lock chal raha hai to error message, warna null
const otpLocked = (orderId, kind) => {
  const a = attempts.get(keyOf(orderId, kind));
  if (!a || !a.lockedUntil) return null;
  if (Date.now() >= a.lockedUntil) { attempts.delete(keyOf(orderId, kind)); return null; }
  const mins = Math.ceil((a.lockedUntil - Date.now()) / 60000);
  return `Too many wrong OTP attempts. Try again in ${mins} min.`;
};

const otpFailed = (orderId, kind) => {
  const k = keyOf(orderId, kind);
  const a = attempts.get(k) || { fails: 0, lockedUntil: 0, at: 0 };
  a.fails += 1;
  a.at = Date.now();
  if (a.fails >= MAX_FAILS) { a.lockedUntil = Date.now() + LOCK_MS; a.fails = 0; }
  attempts.set(k, a);
};

const otpPassed = (orderId, kind) => { attempts.delete(keyOf(orderId, kind)); };

// Purane entries saaf (memory na badhe)
setInterval(() => {
  const now = Date.now();
  for (const [k, a] of attempts) {
    if (now >= a.lockedUntil && now - a.at >= LOCK_MS) attempts.delete(k);
  }
}, LOCK_MS).unref();

module.exports = { otpLocked, otpFailed, otpPassed };
