import crypto from 'node:crypto';
import { neon, Pool, types } from '@neondatabase/serverless';
import { AwsClient } from 'aws4fetch';
import webpush from 'web-push';

// Keep Postgres DATE (OID 1082) as raw 'YYYY-MM-DD' strings across drivers
if (types && typeof types.setTypeParser === 'function') {
  types.setTypeParser(1082, (val) => val);
}

const ALLOWED_ORIGINS = new Set([
  'https://shrlnrm.github.io',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]);

const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const ALLOWED_IMAGE_EXTS = /\.(jpe?g|png|webp|gif)$/i;
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB

const CANONICAL_SLOTS = [
  { start: '07:00 am', end: '08:30 am', label: '07:00 am - 08:30 am' },
  { start: '08:30 am', end: '10:00 am', label: '08:30 am - 10:00 am' },
  { start: '10:00 am', end: '11:30 am', label: '10:00 am - 11:30 am' },
  { start: '11:30 am', end: '01:00 pm', label: '11:30 am - 01:00 pm' },
  { start: '01:00 pm', end: '02:30 pm', label: '01:00 pm - 02:30 pm' },
  { start: '02:30 pm', end: '04:00 pm', label: '02:30 pm - 04:00 pm' },
  { start: '04:00 pm', end: '05:30 pm', label: '04:00 pm - 05:30 pm' },
  { start: '05:30 pm', end: '07:00 pm', label: '05:30 pm - 07:00 pm' },
];

const CANONICAL_SLOT_LABELS = CANONICAL_SLOTS.map((s) => s.label);
const CANONICAL_STARTS = CANONICAL_SLOTS.map((s) => s.start);
const CANONICAL_ENDS = CANONICAL_SLOTS.map((s) => s.end);

const MAX_BOOKING_DAYS = 1;
const MAX_SLOTS_PER_BOOKING = 2;
const MAX_ADVANCE_DAYS = 14;
const MAX_ACTIVE_BOOKINGS_PER_USER = 3;
const MAX_BOOKINGS_PER_FACILITY_PER_DAY = 1;

function addDaysToDateStr(dateStr, days) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

// In-memory sliding-window rate limiter per warm worker instance
const rateLimitStore = new Map();

function getClientIp(request) {
  const xff = request.headers.get('x-forwarded-for');
  if (xff) return xff.split(',')[0].trim();
  return request.headers.get('x-real-ip') || 'unknown';
}

function checkRateLimit(bucket, identifier, maxHits, windowMs) {
  const now = Date.now();
  const key = `${bucket}:${identifier}`;
  const cutoff = now - windowMs;
  const timestamps = (rateLimitStore.get(key) || []).filter((ts) => ts > cutoff);
  if (timestamps.length >= maxHits) {
    const oldest = timestamps[0] || now;
    const retryAfter = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
    return { allowed: false, retryAfter };
  }
  timestamps.push(now);
  rateLimitStore.set(key, timestamps);
  if (rateLimitStore.size > 2000) {
    for (const [k, list] of rateLimitStore.entries()) {
      const fresh = list.filter((ts) => ts > cutoff);
      if (fresh.length === 0) rateLimitStore.delete(k);
      else rateLimitStore.set(k, fresh);
    }
  }
  return { allowed: true, retryAfter: 0 };
}

function getCorsHeaders(request) {
  const origin = request.headers.get('origin');
  const allowOrigin = origin && ALLOWED_ORIGINS.has(origin) ? origin : 'https://shrlnrm.github.io';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    Vary: 'Origin',
  };
}

function isOriginAllowed(request) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  return ALLOWED_ORIGINS.has(origin);
}

function jsonResponse(request, body, status = 200, extraHeaders = {}, isPublic = false) {
  const headers = {
    ...getCorsHeaders(request),
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    ...(isPublic ? {} : { 'Cache-Control': 'no-store' }),
    ...extraHeaders,
  };
  return new Response(JSON.stringify(body), { status, headers });
}

class HttpError extends Error {
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

async function readJsonBody(request, maxBytes = 64 * 1024) {
  const text = await request.text();
  if (!text) return {};
  if (text.length > maxBytes) {
    throw new HttpError(413, 'Request payload too large.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON payload.');
  }
}

function getSql() {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new HttpError(500, 'Server database configuration error.');
  return neon(dbUrl);
}

async function withTransaction(fn) {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new HttpError(500, 'Server database configuration error.');
  const pool = new Pool({ connectionString: dbUrl });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end().catch(() => {});
  }
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

function isValidDateStr(str) {
  return typeof str === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(str);
}

function formatDateOnly(val) {
  if (!val) return null;
  if (typeof val === 'string') return val.slice(0, 10);
  if (val instanceof Date && !isNaN(val.getTime())) {
    const y = val.getUTCFullYear();
    const m = String(val.getUTCMonth() + 1).padStart(2, '0');
    const d = String(val.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(val).slice(0, 10);
}

function getMalaysiaNow() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kuala_Lumpur',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const year = parseInt(map.year, 10);
  const month = parseInt(map.month, 10);
  const day = parseInt(map.day, 10);
  const hour = parseInt(map.hour, 10) % 24;
  const minute = parseInt(map.minute, 10);

  return {
    year,
    month,
    day,
    dateStr: `${map.year}-${map.month}-${map.day}`,
    mins: hour * 60 + minute,
  };
}

function parseTimeMins(timeStr) {
  if (!timeStr) return -1;
  const clean = String(timeStr).trim().toLowerCase();
  const match = clean.match(/^(\d{1,2}):(\d{2})\s*(am|pm)?$/i);
  if (!match) return -1;
  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const period = match[3]?.toLowerCase();
  if (period) {
    if (hours === 12) hours = 0;
    if (period === 'pm') hours += 12;
  }
  return hours * 60 + minutes;
}

function parseSlotRange(slotStr) {
  if (!slotStr) return null;
  const parts = String(slotStr).split('-').map((s) => s.trim());
  if (parts.length !== 2) return null;
  const start = parseTimeMins(parts[0]);
  const end = parseTimeMins(parts[1]);
  if (start < 0 || end < 0 || end <= start) return null;
  return { start, end };
}

function timeRangesOverlap(slotA, slotB) {
  const a = parseSlotRange(slotA);
  const b = parseSlotRange(slotB);
  if (!a || !b) return String(slotA).trim() === String(slotB).trim();
  return a.start < b.end && a.end > b.start;
}

function isCurrentTimeInSlot(slotStr, currentMins) {
  const range = parseSlotRange(slotStr);
  if (!range) return false;
  return currentMins >= range.start && currentMins < range.end;
}

function isSlotBooked(cellDateStr, cellSlot, booking) {
  const cellRange = parseSlotRange(cellSlot);
  const bookingRange = parseSlotRange(booking.time_slot);
  if (!cellRange || !bookingRange) return false;

  const bDate = formatDateOnly(booking.date);
  const bEndDate = formatDateOnly(booking.end_date) || bDate;
  if (!bDate) return false;

  if (cellDateStr < bDate || cellDateStr > bEndDate) return false;
  if (cellDateStr > bDate && cellDateStr < bEndDate) return true;
  if (bDate === bEndDate) {
    return cellRange.start >= bookingRange.start && cellRange.start < bookingRange.end;
  }
  if (cellDateStr === bDate) return cellRange.start >= bookingRange.start;
  if (cellDateStr === bEndDate) return cellRange.start < bookingRange.end;
  return false;
}

function expandSlotsInRange(startDate, endDate, startTime, endTime) {
  const sTimeIdx = CANONICAL_STARTS.indexOf(startTime);
  const eTimeIdx = CANONICAL_ENDS.indexOf(endTime);
  if (sTimeIdx === -1 || eTimeIdx === -1) return [];
  if (startDate === endDate && sTimeIdx > eTimeIdx) return [];

  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  const curr = new Date(Date.UTC(sy, sm - 1, sd));
  const end = new Date(Date.UTC(ey, em - 1, ed));

  const diffDays = Math.round((end.getTime() - curr.getTime()) / 86400000);
  if (diffDays < 0 || diffDays > 60) return [];

  const slots = [];
  while (curr <= end) {
    const y = curr.getUTCFullYear();
    const m = String(curr.getUTCMonth() + 1).padStart(2, '0');
    const d = String(curr.getUTCDate()).padStart(2, '0');
    const dateStr = `${y}-${m}-${d}`;

    const startIdx = dateStr === startDate ? sTimeIdx : 0;
    const endIdx = dateStr === endDate ? eTimeIdx : CANONICAL_SLOTS.length - 1;

    for (let i = startIdx; i <= endIdx; i++) {
      slots.push({
        date: dateStr,
        time_slot: CANONICAL_SLOTS[i].label,
        startMins: parseTimeMins(CANONICAL_SLOTS[i].start),
      });
    }
    curr.setUTCDate(curr.getUTCDate() + 1);
  }
  return slots;
}

// ─── Password Hashing (scrypt + Legacy SHA-256 Auto-Upgrade) ────────────────

function hashPasswordScrypt(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function constantTimeHexEqual(hexA, hexB) {
  if (typeof hexA !== 'string' || typeof hexB !== 'string' || hexA.length !== hexB.length) {
    return false;
  }
  const bufA = Buffer.from(hexA, 'hex');
  const bufB = Buffer.from(hexB, 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function constantTimeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPassword(password, storedHash) {
  if (typeof storedHash !== 'string' || !storedHash) {
    return { ok: false, needsUpgrade: false };
  }
  if (storedHash.startsWith('scrypt$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return { ok: false, needsUpgrade: false };
    const [, salt, hashHex] = parts;
    const derivedHex = crypto.scryptSync(password, salt, 64).toString('hex');
    return { ok: constantTimeHexEqual(derivedHex, hashHex), needsUpgrade: false };
  }
  // Legacy 64-char SHA-256 support with transparent upgrade on login
  const legacySha = crypto.createHash('sha256').update(password).digest('hex');
  return { ok: constantTimeHexEqual(legacySha, storedHash), needsUpgrade: true };
}

// ─── Signed HS256 JWT Session Management ────────────────────────────────────

function base64UrlEncode(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  const raw = str.replace(/-/g, '+').replace(/_/g, '/');
  const padded = raw + '='.repeat((4 - (raw.length % 4)) % 4);
  return Buffer.from(padded, 'base64').toString('utf8');
}

function getSessionSecret() {
  const secret = process.env.AUTH_SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new HttpError(500, 'Server session configuration error.');
  }
  return secret;
}

function signJwt(payload, ttlSeconds) {
  const secret = getSessionSecret();
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    ...payload,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const headerB64 = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payloadB64 = base64UrlEncode(JSON.stringify(fullPayload));
  const data = `${headerB64}.${payloadB64}`;
  const sig = base64UrlEncode(crypto.createHmac('sha256', secret).update(data).digest());
  return `${data}.${sig}`;
}

function verifyJwt(token) {
  const secret = getSessionSecret();
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerB64, payloadB64, sigB64] = parts;
  const data = `${headerB64}.${payloadB64}`;
  const expectedSig = base64UrlEncode(crypto.createHmac('sha256', secret).update(data).digest());
  if (!constantTimeStringEqual(sigB64, expectedSig)) return null;

  try {
    const payload = JSON.parse(base64UrlDecode(payloadB64));
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
    if (!payload.sub || !payload.accountType) return null;
    return payload;
  } catch {
    return null;
  }
}

async function requireAuth(request, allowedAccountTypes = ['user', 'admin']) {
  const authHeader = request.headers.get('authorization') || '';
  if (!authHeader.toLowerCase().startsWith('bearer ')) {
    throw new HttpError(401, 'Authentication required.');
  }
  const token = authHeader.slice(7).trim();
  const claims = verifyJwt(token);
  if (!claims) {
    throw new HttpError(401, 'Session expired or invalid. Please log in again.');
  }
  if (!allowedAccountTypes.includes(claims.accountType)) {
    throw new HttpError(403, 'Insufficient permissions.');
  }

  const sql = getSql();
  if (claims.accountType === 'admin') {
    const rows = await sql`
      SELECT admin_id, email, role FROM public."Admin"
      WHERE admin_id = ${claims.sub} AND role = 'superadmin'
      LIMIT 1
    `;
    if (!rows.length) throw new HttpError(401, 'Admin account no longer active.');
    return {
      id: rows[0].admin_id,
      email: rows[0].email,
      role: rows[0].role,
      accountType: 'admin',
    };
  }

  const rows = await sql`
    SELECT user_id, email, role, is_verified FROM public."User"
    WHERE user_id = ${claims.sub}
    LIMIT 1
  `;
  if (!rows.length || rows[0].is_verified === false) {
    throw new HttpError(401, 'User account not found or not verified.');
  }
  return {
    id: rows[0].user_id,
    email: rows[0].email,
    role: rows[0].role,
    accountType: 'user',
  };
}

// ─── External Integrations (Internal Server Helpers Only) ───────────────────

async function verifyTurnstileToken(token, request) {
  if (!token || typeof token !== 'string') {
    throw new HttpError(400, 'Please complete the security check.');
  }
  const secretKey = process.env.TURNSTILE_SECRET_KEY;
  if (!secretKey) {
    throw new HttpError(500, 'Turnstile verification is not configured.');
  }

  const formData = new URLSearchParams();
  formData.append('secret', secretKey);
  formData.append('response', token);
  const ip = getClientIp(request);
  if (ip && ip !== 'unknown') formData.append('remoteip', ip);

  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: formData,
  });
  const data = await res.json().catch(() => ({}));
  if (!data.success) {
    throw new HttpError(400, 'Security check failed. Please try again.');
  }
}

function buildAppBaseUrl(request) {
  const origin = request.headers.get('origin') || '';
  if (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) {
    return origin.replace(/\/+$/, '');
  }
  return 'https://shrlnrm.github.io/umpsa-pekan-sport-facility-booking-system';
}

async function sendBrevoEmailInternal({ toEmail, subject, htmlContent }) {
  const brevoKey = process.env.BREVO_API_KEY;
  if (!brevoKey) throw new HttpError(500, 'Email service not configured.');

  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'api-key': brevoKey,
    },
    body: JSON.stringify({
      sender: { name: 'UMPSA Sports', email: 'umpsasportsbooking@gmail.com' },
      to: [{ email: toEmail }],
      subject,
      htmlContent,
    }),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    console.error('Brevo API error:', res.status, errBody);
    throw new HttpError(502, 'Failed to send email. Please try again later.');
  }
}

async function sendPushInternal({ target, targetUserId, targetAdminId, payload }) {
  try {
    const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
    const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
    if (!vapidPublicKey || !vapidPrivateKey) return;

    webpush.setVapidDetails('mailto:umpsasportsbooking@gmail.com', vapidPublicKey, vapidPrivateKey);
    const sql = getSql();

    let subscriptions = [];
    if (target === 'user' && targetUserId) {
      subscriptions = await sql`SELECT id, subscription FROM public."PushSubscriptions" WHERE user_id = ${targetUserId}`;
    } else if (target === 'all_users') {
      subscriptions = await sql`SELECT id, subscription FROM public."PushSubscriptions" WHERE user_id IS NOT NULL`;
    } else if (target === 'all_admins') {
      subscriptions = await sql`SELECT id, subscription FROM public."PushSubscriptions" WHERE admin_id IS NOT NULL`;
    } else if (target === 'admin' && targetAdminId) {
      subscriptions = await sql`SELECT id, subscription FROM public."PushSubscriptions" WHERE admin_id = ${targetAdminId}`;
    }

    if (!subscriptions.length) return;

    await Promise.all(
      subscriptions.map((sub) =>
        webpush.sendNotification(sub.subscription, JSON.stringify(payload)).catch(async (err) => {
          if (err.statusCode === 410 || err.statusCode === 404) {
            await sql`DELETE FROM public."PushSubscriptions" WHERE id = ${sub.id}`.catch(() => {});
          }
        })
      )
    );
  } catch (err) {
    console.error('Internal push error:', err);
  }
}

function detectImageMagicBytes(bytes) {
  if (!bytes || bytes.length < 12) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // GIF87a / GIF89a
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

// ─── Route Handlers: Public (Read-Only, Zero PII) ───────────────────────────

async function handlePublicFacilities(request) {
  const sql = getSql();
  const myt = getMalaysiaNow();

  const facilities = await sql`
    SELECT facility_id, name, type, status, max_capacity, location, image_url, created_at
    FROM public."Facility"
    ORDER BY name ASC
  `;

  const activeBookings = await sql`
    SELECT facility_id, num_of_participant, time_slot
    FROM public."Booking"
    WHERE status = 'Confirmed'
      AND date <= ${myt.dateStr}::date
      AND COALESCE(end_date, date) >= ${myt.dateStr}::date
  `;

  const activeCounts = {};
  for (const b of activeBookings) {
    if (isCurrentTimeInSlot(b.time_slot, myt.mins)) {
      activeCounts[b.facility_id] = (activeCounts[b.facility_id] || 0) + (b.num_of_participant || 0);
    }
  }

  // Rank popular facilities using Confirmed + Passed bookings in current MYT month, fallback previous month
  const currMonthStart = `${myt.year}-${String(myt.month).padStart(2, '0')}-01`;
  const nextM = myt.month === 12 ? 1 : myt.month + 1;
  const nextY = myt.month === 12 ? myt.year + 1 : myt.year;
  const currMonthEnd = `${nextY}-${String(nextM).padStart(2, '0')}-01`;

  let popularRows = await sql`
    SELECT facility_id, COUNT(*)::int AS cnt
    FROM public."Booking"
    WHERE status IN ('Confirmed', 'Passed')
      AND date >= ${currMonthStart}::date
      AND date < ${currMonthEnd}::date
    GROUP BY facility_id
    ORDER BY cnt DESC
    LIMIT 3
  `;

  if (!popularRows.length) {
    const prevM = myt.month === 1 ? 12 : myt.month - 1;
    const prevY = myt.month === 1 ? myt.year - 1 : myt.year;
    const prevStart = `${prevY}-${String(prevM).padStart(2, '0')}-01`;
    popularRows = await sql`
      SELECT facility_id, COUNT(*)::int AS cnt
      FROM public."Booking"
      WHERE status IN ('Confirmed', 'Passed')
        AND date >= ${prevStart}::date
        AND date < ${currMonthStart}::date
      GROUP BY facility_id
      ORDER BY cnt DESC
      LIMIT 3
    `;
  }

  const popularIds = popularRows.map((r) => r.facility_id);
  for (const f of facilities) {
    if (popularIds.length >= 3) break;
    if (!popularIds.includes(f.facility_id)) popularIds.push(f.facility_id);
  }

  const enriched = facilities.map((f) => ({
    ...f,
    current_capacity: activeCounts[f.facility_id] || 0,
  }));

  return jsonResponse(request, { facilities: enriched, popularIds }, 200, {}, true);
}

async function handlePublicFacilityAvailability(request, facilityId, url) {
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!isValidDateStr(from) || !isValidDateStr(to)) {
    throw new HttpError(400, 'Query parameters "from" and "to" (YYYY-MM-DD) are required.');
  }

  const sql = getSql();
  const facRows = await sql`
    SELECT facility_id, name, type, status, max_capacity, location, image_url
    FROM public."Facility"
    WHERE facility_id = ${facilityId}
    LIMIT 1
  `;
  if (!facRows.length) throw new HttpError(404, 'Facility not found.');

  // Strictly non-PII slot occupancy only
  const bookings = await sql`
    SELECT date, end_date, time_slot
    FROM public."Booking"
    WHERE facility_id = ${facilityId}
      AND status = 'Confirmed'
      AND date <= ${to}::date
      AND COALESCE(end_date, date) >= ${from}::date
  `;

  const closures = await sql`
    SELECT date, time_slot
    FROM public."Facility_Closure"
    WHERE facility_id = ${facilityId}
      AND date >= ${from}::date
      AND date <= ${to}::date
  `;

  return jsonResponse(
    request,
    {
      facility: facRows[0],
      bookings: bookings.map((b) => ({
        date: formatDateOnly(b.date),
        end_date: formatDateOnly(b.end_date) || formatDateOnly(b.date),
        time_slot: b.time_slot,
      })),
      closures: closures.map((c) => ({
        date: formatDateOnly(c.date),
        time_slot: c.time_slot,
      })),
    },
    200,
    {},
    true
  );
}

async function handlePublicAnnouncements(request) {
  const sql = getSql();
  const announcements = await sql`
    SELECT announcement_id, title, content, image_url, date_posted
    FROM public."Announcement"
    ORDER BY date_posted DESC
  `;
  return jsonResponse(request, { announcements }, 200, {}, true);
}

// ─── Route Handlers: Auth ───────────────────────────────────────────────────

async function handleAuthLogin(request) {
  const ip = getClientIp(request);
  const rl = checkRateLimit('auth_login', ip, 15, 10 * 60 * 1000);
  if (!rl.allowed) {
    return jsonResponse(request, { error: 'Too many login attempts. Please wait a few minutes.' }, 429, {
      'Retry-After': String(rl.retryAfter),
    });
  }

  const body = await readJsonBody(request);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const role = typeof body.role === 'string' ? body.role.trim() : '';
  const turnstileToken = body.turnstileToken;
  const rememberMe = !!body.rememberMe;

  if (!email || !password || !role) {
    throw new HttpError(400, 'All fields are required.');
  }

  await verifyTurnstileToken(turnstileToken, request);
  const sql = getSql();
  const ttlSeconds = rememberMe ? 7 * 86400 : 12 * 3600;

  if (role === 'superadmin') {
    const admins = await sql`
      SELECT admin_id, email, password, role
      FROM public."Admin"
      WHERE LOWER(email) = ${email} AND role = 'superadmin'
      LIMIT 1
    `;
    if (!admins.length) throw new HttpError(401, 'Invalid admin credentials.');

    const admin = admins[0];
    const check = verifyPassword(password, admin.password);
    if (!check.ok) throw new HttpError(401, 'Invalid admin credentials.');

    if (check.needsUpgrade) {
      const upgraded = hashPasswordScrypt(password);
      await sql`UPDATE public."Admin" SET password = ${upgraded} WHERE admin_id = ${admin.admin_id}`;
    }

    const token = signJwt({ sub: admin.admin_id, email: admin.email, role: admin.role, accountType: 'admin' }, ttlSeconds);
    return jsonResponse(request, {
      success: true,
      token,
      account: { id: admin.admin_id, email: admin.email, role: admin.role, accountType: 'admin' },
    });
  }

  if (role !== 'student' && role !== 'staff') {
    throw new HttpError(400, 'Invalid role selected.');
  }

  const users = await sql`
    SELECT user_id, email, password, role, is_verified
    FROM public."User"
    WHERE LOWER(email) = ${email} AND role = ${role}
    LIMIT 1
  `;
  if (!users.length) throw new HttpError(401, 'Invalid email, password, or role.');

  const user = users[0];
  const check = verifyPassword(password, user.password);
  if (!check.ok) throw new HttpError(401, 'Invalid email, password, or role.');

  if (user.is_verified === false) {
    throw new HttpError(403, 'Please verify your email address before logging in. Check your inbox.');
  }

  if (check.needsUpgrade) {
    const upgraded = hashPasswordScrypt(password);
    await sql`UPDATE public."User" SET password = ${upgraded} WHERE user_id = ${user.user_id}`;
  }

  const token = signJwt({ sub: user.user_id, email: user.email, role: user.role, accountType: 'user' }, ttlSeconds);
  return jsonResponse(request, {
    success: true,
    token,
    account: { id: user.user_id, email: user.email, role: user.role, accountType: 'user' },
  });
}

async function handleAuthRegister(request) {
  const ip = getClientIp(request);
  const rl = checkRateLimit('auth_register', ip, 10, 10 * 60 * 1000);
  if (!rl.allowed) {
    return jsonResponse(request, { error: 'Too many registration attempts. Please try again later.' }, 429, {
      'Retry-After': String(rl.retryAfter),
    });
  }

  const body = await readJsonBody(request);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const role = typeof body.role === 'string' ? body.role.trim() : '';

  if (!isValidEmail(email) || !password || !role) {
    throw new HttpError(400, 'All fields are required.');
  }
  if (role === 'student') {
    if (!email.endsWith('@adab.umpsa.edu.my')) {
      throw new HttpError(400, 'Student registration requires an @adab.umpsa.edu.my email address.');
    }
  } else if (role === 'staff') {
    if (!email.endsWith('@umpsa.edu.my') || email.endsWith('@adab.umpsa.edu.my')) {
      throw new HttpError(400, 'Staff registration requires an @umpsa.edu.my email address.');
    }
  } else {
    throw new HttpError(400, 'Invalid role selected.');
  }
  if (password.length < 8 || password.length > 200) {
    throw new HttpError(400, 'Password must be at least 8 characters.');
  }

  await verifyTurnstileToken(body.turnstileToken, request);
  const sql = getSql();

  const existing = await sql`
    SELECT user_id FROM public."User" WHERE LOWER(email) = ${email} LIMIT 1
  `;
  if (existing.length) {
    throw new HttpError(409, 'This email is already registered.');
  }

  const hashedPass = hashPasswordScrypt(password);
  const verificationToken = crypto.randomBytes(32).toString('hex');

  await sql`
    INSERT INTO public."User" (email, password, role, verification_token, is_verified)
    VALUES (${email}, ${hashedPass}, ${role}, ${verificationToken}, FALSE)
  `;

  const appBase = buildAppBaseUrl(request);
  const verifyLink = `${appBase}/VerifyEmailPage/VerifyEmailPage.html?token=${verificationToken}&email=${encodeURIComponent(email)}`;
  const safeLink = escapeHtml(verifyLink);

  await sendBrevoEmailInternal({
    toEmail: email,
    subject: 'Verify Your Email - UMPSA Sports Booking',
    htmlContent: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
        <h2 style="color: #009ca6;">Email Verification</h2>
        <p>Hello,</p>
        <p>Thank you for registering for the UMPSA Sport Facility Booking System.</p>
        <p>Please click the button below to verify your email address and activate your account.</p>
        <a href="${safeLink}" style="display: inline-block; background-color: #009ca6; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px; font-weight: bold; margin: 20px 0;">Verify My Email</a>
        <p>If you didn't register for this account, you can safely ignore this email.</p>
        <hr style="border: none; border-top: 1px solid #eaeaea; margin-top: 30px;">
        <p style="font-size: 12px; color: #666;">UMPSA Pekan</p>
      </div>
    `,
  });

  return jsonResponse(request, {
    success: true,
    message: 'Account created! Please check your email to verify your account.',
  }, 201);
}

async function handleAuthVerifyEmail(request) {
  const body = await readJsonBody(request);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const token = typeof body.token === 'string' ? body.token.trim() : '';

  if (!isValidEmail(email) || !token) {
    throw new HttpError(400, 'Invalid or broken verification link. Please request a new one.');
  }

  const sql = getSql();
  const rows = await sql`
    SELECT user_id, verification_token, is_verified
    FROM public."User"
    WHERE LOWER(email) = ${email}
    LIMIT 1
  `;
  if (!rows.length) throw new HttpError(404, 'Account not found.');

  const user = rows[0];
  if (user.is_verified) {
    return jsonResponse(request, { success: true, alreadyVerified: true });
  }
  if (!constantTimeStringEqual(token, user.verification_token || '')) {
    throw new HttpError(400, 'Invalid verification token.');
  }

  await sql`
    UPDATE public."User"
    SET is_verified = TRUE, verification_token = NULL
    WHERE user_id = ${user.user_id}
  `;

  return jsonResponse(request, { success: true });
}

async function handleAuthForgotPassword(request) {
  const ip = getClientIp(request);
  const rl = checkRateLimit('auth_forgot', ip, 10, 10 * 60 * 1000);
  if (!rl.allowed) {
    return jsonResponse(request, { error: 'Too many reset requests. Please try again later.' }, 429, {
      'Retry-After': String(rl.retryAfter),
    });
  }

  const body = await readJsonBody(request);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!isValidEmail(email)) {
    throw new HttpError(400, 'Please enter a valid email address.');
  }

  await verifyTurnstileToken(body.turnstileToken, request);
  const sql = getSql();

  let table = 'User';
  let accountId = null;
  let canonicalEmail = email;

  const users = await sql`SELECT user_id, email FROM public."User" WHERE LOWER(email) = ${email} LIMIT 1`;
  if (users.length) {
    accountId = users[0].user_id;
    canonicalEmail = users[0].email;
  } else {
    table = 'Admin';
    const admins = await sql`SELECT admin_id, email FROM public."Admin" WHERE LOWER(email) = ${email} LIMIT 1`;
    if (admins.length) {
      accountId = admins[0].admin_id;
      canonicalEmail = admins[0].email;
    }
  }

  if (accountId !== null) {
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 15 * 60000).toISOString();

    if (table === 'User') {
      await sql`
        UPDATE public."User" SET reset_token = ${token}, reset_token_expires = ${expiresAt}
        WHERE user_id = ${accountId}
      `;
    } else {
      await sql`
        UPDATE public."Admin" SET reset_token = ${token}, reset_token_expires = ${expiresAt}
        WHERE admin_id = ${accountId}
      `;
    }

    const appBase = buildAppBaseUrl(request);
    const resetLink = `${appBase}/ResetPasswordPage/ResetPasswordPage.html?token=${token}&email=${encodeURIComponent(canonicalEmail)}&type=${table}`;
    const safeLink = escapeHtml(resetLink);

    await sendBrevoEmailInternal({
      toEmail: canonicalEmail,
      subject: 'Reset Your Password - UMPSA Sports Booking',
      htmlContent: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px;">
          <h2 style="color: #009ca6;">Password Reset Request</h2>
          <p>Hello,</p>
          <p>You recently requested to reset your password for your UMPSA Sport Facility Booking System account.</p>
          <p>Click the button below to set a new password. This link is valid for 15 minutes.</p>
          <a href="${safeLink}" style="display: inline-block; background-color: #009ca6; color: white; padding: 12px 24px; text-decoration: none; border-radius: 4px; font-weight: bold; margin: 20px 0;">Reset My Password</a>
          <p>If you didn't request this, you can safely ignore this email.</p>
          <hr style="border: none; border-top: 1px solid #eaeaea; margin-top: 30px;">
          <p style="font-size: 12px; color: #666;">UMPSA Pekan</p>
        </div>
      `,
    });
  }

  // Generic success prevents account enumeration
  return jsonResponse(request, {
    success: true,
    message: 'If an account exists for that email, a password reset link has been sent.',
  });
}

async function handleAuthResetPassword(request) {
  const body = await readJsonBody(request);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  const type = typeof body.type === 'string' ? body.type.trim() : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';

  if (!isValidEmail(email) || !token || (type !== 'User' && type !== 'Admin')) {
    throw new HttpError(400, 'Invalid or broken reset link. Please request a new one.');
  }
  if (newPassword.length < 8 || newPassword.length > 200) {
    throw new HttpError(400, 'Password must be at least 8 characters.');
  }

  const sql = getSql();
  const rows =
    type === 'User'
      ? await sql`SELECT user_id AS id, reset_token, reset_token_expires FROM public."User" WHERE LOWER(email) = ${email} LIMIT 1`
      : await sql`SELECT admin_id AS id, reset_token, reset_token_expires FROM public."Admin" WHERE LOWER(email) = ${email} LIMIT 1`;

  if (!rows.length) throw new HttpError(404, 'Account not found.');

  const row = rows[0];
  if (!constantTimeStringEqual(token, row.reset_token || '')) {
    throw new HttpError(400, 'Invalid reset token. Please request a new link.');
  }
  if (!row.reset_token_expires || new Date(row.reset_token_expires) < new Date()) {
    throw new HttpError(400, 'Reset link has expired. Please request a new one.');
  }

  const hashedPass = hashPasswordScrypt(newPassword);
  if (type === 'User') {
    await sql`
      UPDATE public."User"
      SET password = ${hashedPass}, reset_token = NULL, reset_token_expires = NULL
      WHERE user_id = ${row.id}
    `;
  } else {
    await sql`
      UPDATE public."Admin"
      SET password = ${hashedPass}, reset_token = NULL, reset_token_expires = NULL
      WHERE admin_id = ${row.id}
    `;
  }

  return jsonResponse(request, { success: true });
}

async function handleAuthMe(request) {
  const account = await requireAuth(request, ['user', 'admin']);
  return jsonResponse(request, { authenticated: true, account });
}

// ─── Route Handlers: Authenticated Student / Staff Users ────────────────────

async function handleUserGetBookings(request, user) {
  const sql = getSql();
  const rows = await sql`
    SELECT
      b.booking_id,
      b.num_of_participant,
      b.date,
      b.end_date,
      b.time_slot,
      b.purpose,
      b.invoice_number,
      b.created_at,
      b.cancelled_at,
      b.status,
      b.cancel_reason,
      f.name AS facility_name
    FROM public."Booking" b
    LEFT JOIN public."Facility" f ON f.facility_id = b.facility_id
    WHERE b.user_id = ${user.id}
    ORDER BY b.created_at DESC
  `;

  const bookings = rows.map((r) => ({
    ...r,
    date: formatDateOnly(r.date),
    end_date: formatDateOnly(r.end_date),
  }));

  return jsonResponse(request, { bookings });
}

async function handleUserCreateBooking(request, user) {
  const body = await readJsonBody(request);
  const facilityId = parseInt(body.facilityId, 10);
  const startDate = typeof body.startDate === 'string' ? body.startDate.trim() : '';
  const endDate = typeof body.endDate === 'string' && body.endDate.trim() ? body.endDate.trim() : startDate;
  const startTime = typeof body.startTime === 'string' ? body.startTime.trim().toLowerCase() : '';
  const endTime = typeof body.endTime === 'string' ? body.endTime.trim().toLowerCase() : '';
  const purpose = typeof body.purpose === 'string' ? body.purpose.trim() : '';
  const participants = parseInt(body.participants, 10);

  if (!Number.isInteger(facilityId) || facilityId <= 0) throw new HttpError(400, 'Invalid facility selected.');
  if (!isValidDateStr(startDate) || !isValidDateStr(endDate)) throw new HttpError(400, 'Valid booking dates are required.');
  if (startDate > endDate) throw new HttpError(400, 'End Date must be after or equal to Start Date.');
  if (startDate !== endDate) {
    throw new HttpError(
      400,
      'Casual bookings are limited to a single day. For multi-day events or tournaments, contact UMPSA Sports Centre 7 to 14 working days in advance.'
    );
  }
  if (!purpose || purpose.length > 500) throw new HttpError(400, 'Event purpose is required (max 500 characters).');
  if (!Number.isInteger(participants) || participants < 1 || participants > 10000) {
    throw new HttpError(400, 'Number of participants must be at least 1.');
  }

  const myt = getMalaysiaNow();
  if (startDate < myt.dateStr || endDate < myt.dateStr) {
    throw new HttpError(400, 'You cannot book past dates.');
  }

  const maxAdvanceDate = addDaysToDateStr(myt.dateStr, MAX_ADVANCE_DAYS);
  if (startDate > maxAdvanceDate) {
    throw new HttpError(400, `Bookings can only be made up to ${MAX_ADVANCE_DAYS} days in advance (latest date: ${maxAdvanceDate}).`);
  }

  const slotsToBook = expandSlotsInRange(startDate, endDate, startTime, endTime);
  if (!slotsToBook.length) {
    throw new HttpError(400, 'Invalid time slot range selected.');
  }
  if (slotsToBook.length > MAX_SLOTS_PER_BOOKING) {
    throw new HttpError(400, `Each booking is limited to ${MAX_SLOTS_PER_BOOKING} consecutive slots (3 hours max).`);
  }

  // Block elapsed slots today in Malaysia Time (UTC+8)
  const pastToday = slotsToBook.find((s) => s.date === myt.dateStr && s.startMins <= myt.mins);
  if (pastToday) {
    throw new HttpError(400, `Slot ${pastToday.time_slot} on ${pastToday.date} has already passed.`);
  }

  const booking = await withTransaction(async (client) => {
    // Advisory locks (always user first, then facility) prevent race conditions without deadlocks
    await client.query('SELECT pg_advisory_xact_lock(2, $1)', [user.id]);
    await client.query('SELECT pg_advisory_xact_lock(1, $1)', [facilityId]);

    const userBookingsRes = await client.query(
      `SELECT booking_id, facility_id, date, end_date, time_slot
       FROM public."Booking"
       WHERE user_id = $1
         AND status = 'Confirmed'
         AND COALESCE(end_date, date) >= $2::date`,
      [user.id, myt.dateStr]
    );
    const activeUpcoming = userBookingsRes.rows.filter((b) => {
      const bEndDate = formatDateOnly(b.end_date) || formatDateOnly(b.date);
      if (!bEndDate) return false;
      if (bEndDate > myt.dateStr) return true;
      const range = parseSlotRange(b.time_slot);
      return range ? range.end > myt.mins : true;
    });

    if (activeUpcoming.length >= MAX_ACTIVE_BOOKINGS_PER_USER) {
      throw new HttpError(
        400,
        `You already have ${MAX_ACTIVE_BOOKINGS_PER_USER} active upcoming bookings. Cancel an existing booking or wait for one to finish before booking again.`
      );
    }

    const sameFacilityDayCount = activeUpcoming.filter((b) => {
      if (Number(b.facility_id) !== facilityId) return false;
      const bDate = formatDateOnly(b.date) || '';
      const bEndDate = formatDateOnly(b.end_date) || bDate;
      return bDate <= startDate && bEndDate >= startDate;
    }).length;

    if (sameFacilityDayCount >= MAX_BOOKINGS_PER_FACILITY_PER_DAY) {
      throw new HttpError(400, `You already have a confirmed booking for this facility on ${startDate}.`);
    }

    const facRes = await client.query(
      'SELECT facility_id, name, status, max_capacity FROM public."Facility" WHERE facility_id = $1 LIMIT 1',
      [facilityId]
    );
    if (!facRes.rows.length) throw new HttpError(404, 'Facility not found.');
    const fac = facRes.rows[0];

    if (fac.status === 'In Maintenance') {
      throw new HttpError(400, 'This facility is currently under maintenance and cannot be booked.');
    }
    if (fac.max_capacity != null && participants > fac.max_capacity) {
      throw new HttpError(400, `Number of participants exceeds facility capacity (Max: ${fac.max_capacity}).`);
    }

    const closuresRes = await client.query(
      `SELECT date, time_slot FROM public."Facility_Closure"
       WHERE facility_id = $1 AND date >= $2::date AND date <= $3::date`,
      [facilityId, startDate, endDate]
    );
    const closures = closuresRes.rows.map((c) => ({
      date: formatDateOnly(c.date),
      time_slot: c.time_slot,
    }));

    let existingBookings = [];
    if (fac.max_capacity != null) {
      const bookRes = await client.query(
        `SELECT date, end_date, time_slot FROM public."Booking"
         WHERE facility_id = $1
           AND status = 'Confirmed'
           AND date <= $3::date
           AND COALESCE(end_date, date) >= $2::date`,
        [facilityId, startDate, endDate]
      );
      existingBookings = bookRes.rows;
    }

    const conflicts = slotsToBook.filter((slot) => {
      const isClosed = closures.some(
        (c) => c.date === slot.date && (!c.time_slot || timeRangesOverlap(c.time_slot, slot.time_slot))
      );
      const isBooked =
        fac.max_capacity != null && existingBookings.some((b) => isSlotBooked(slot.date, slot.time_slot, b));
      return isClosed || isBooked;
    });

    if (conflicts.length > 0) {
      const list = conflicts
        .slice(0, 3)
        .map((c) => `${c.date} ${c.time_slot}`)
        .join(', ');
      throw new HttpError(
        409,
        `Some slots in your range are unavailable: ${list}${conflicts.length > 3 ? ' ...' : ''}`,
        { conflicts }
      );
    }

    const sessionSuffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    const dateCode = myt.dateStr.slice(2).replace(/-/g, '');
    const invoiceNumber = `INV-${dateCode}-${sessionSuffix}`;
    const timeSlotStr = `${startTime} - ${endTime}`;

    const insertRes = await client.query(
      `INSERT INTO public."Booking"
       (user_id, facility_id, date, end_date, time_slot, num_of_participant, purpose, status, invoice_number)
       VALUES ($1, $2, $3::date, $4::date, $5, $6, $7, 'Confirmed', $8)
       RETURNING booking_id, invoice_number, date, end_date, time_slot, status`,
      [user.id, facilityId, startDate, endDate, timeSlotStr, participants, purpose, invoiceNumber]
    );

    return insertRes.rows[0];
  });

  // Notify admins (fire and forget)
  sendPushInternal({
    target: 'all_admins',
    payload: { title: 'New Booking', body: 'A user has submitted a new facility booking.' },
  });

  return jsonResponse(request, { success: true, booking }, 201);
}

async function handleUserCancelBooking(request, user, invoice) {
  if (!invoice) throw new HttpError(400, 'Invoice number is required.');
  const myt = getMalaysiaNow();
  const sql = getSql();

  const existing = await sql`
    SELECT booking_id, status, COALESCE(end_date, date) AS last_date
    FROM public."Booking"
    WHERE invoice_number = ${invoice} AND user_id = ${user.id}
    LIMIT 1
  `;
  if (!existing.length) throw new HttpError(404, 'Booking not found.');

  const row = existing[0];
  if (row.status !== 'Confirmed') {
    throw new HttpError(400, 'Only confirmed bookings can be cancelled.');
  }
  if (formatDateOnly(row.last_date) < myt.dateStr) {
    throw new HttpError(400, 'Past bookings cannot be cancelled.');
  }

  await sql`
    UPDATE public."Booking"
    SET status = 'Cancelled', cancelled_at = NOW()
    WHERE invoice_number = ${invoice} AND user_id = ${user.id} AND status = 'Confirmed'
  `;

  return jsonResponse(request, { success: true });
}

async function handleUserGetReports(request, user) {
  const sql = getSql();
  const reports = await sql`
    SELECT r.report_id, r.facility_id, r.issue_description, r.image_proof, r.status, r.created_at,
           f.name AS facility_name
    FROM public."Report" r
    LEFT JOIN public."Facility" f ON f.facility_id = r.facility_id
    WHERE r.user_id = ${user.id}
    ORDER BY r.created_at DESC
  `;
  return jsonResponse(request, { reports });
}

async function handleUserCreateReport(request, user) {
  const body = await readJsonBody(request);
  const facilityId = parseInt(body.facilityId, 10);
  const issueDescription = typeof body.issueDescription === 'string' ? body.issueDescription.trim() : '';
  const imageProof = typeof body.imageProof === 'string' ? body.imageProof.trim() : '';

  if (!Number.isInteger(facilityId) || facilityId <= 0) throw new HttpError(400, 'Please select a facility.');
  if (!issueDescription || issueDescription.length > 2000) {
    throw new HttpError(400, 'Issue description is required (max 2000 characters).');
  }

  const s3Endpoint = (process.env.AWS_ENDPOINT_URL_S3 || '').replace(/\/+$/, '');
  const expectedPrefix = `${s3Endpoint}/reports/${user.id}/`;
  if (!s3Endpoint || !imageProof.startsWith(expectedPrefix)) {
    throw new HttpError(400, 'Valid uploaded photo proof is required.');
  }

  const sql = getSql();
  const fac = await sql`SELECT facility_id FROM public."Facility" WHERE facility_id = ${facilityId} LIMIT 1`;
  if (!fac.length) throw new HttpError(404, 'Facility not found.');

  const inserted = await sql`
    INSERT INTO public."Report" (user_id, facility_id, issue_description, image_proof, status)
    VALUES (${user.id}, ${facilityId}, ${issueDescription}, ${imageProof}, 'Pending')
    RETURNING report_id, facility_id, issue_description, image_proof, status, created_at
  `;

  sendPushInternal({
    target: 'all_admins',
    payload: { title: 'New Facility Report', body: 'A user has submitted a new issue report.' },
  });

  return jsonResponse(request, { success: true, report: inserted[0] }, 201);
}

async function handleAiPredictCrowd(request, user) {
  const rl = checkRateLimit('ai_predict', `${user.id}:${getClientIp(request)}`, 15, 10 * 60 * 1000);
  if (!rl.allowed) {
    return jsonResponse(request, { success: false, error: 'Too many AI prediction requests. Please wait a moment.' }, 429, {
      'Retry-After': String(rl.retryAfter),
    });
  }

  const body = await readJsonBody(request);
  const facilityId = parseInt(body.facilityId, 10);
  if (!Number.isInteger(facilityId) || facilityId <= 0) {
    throw new HttpError(400, 'Invalid facilityId.');
  }

  const sql = getSql();
  const facRows = await sql`SELECT name FROM public."Facility" WHERE facility_id = ${facilityId} LIMIT 1`;
  if (!facRows.length) throw new HttpError(404, 'Facility not found.');
  const facilityName = facRows[0].name;

  const history = await sql`
    SELECT date, time_slot, num_of_participant
    FROM public."Booking"
    WHERE facility_id = ${facilityId} AND status IN ('Confirmed', 'Passed')
    ORDER BY date DESC
    LIMIT 30
  `;

  let bookingStats = 'No historical bookings found yet.';
  if (history.length > 0) {
    bookingStats = history
      .map((b) => {
        const dStr = formatDateOnly(b.date);
        const dayOfWeek = new Date(`${dStr}T00:00:00Z`).toLocaleDateString('en-US', {
          weekday: 'long',
          timeZone: 'UTC',
        });
        return `Day: ${dayOfWeek}, Time: ${b.time_slot}, Participants: ${b.num_of_participant}`;
      })
      .join('\n');
  }

  const systemPrompt =
    'You are an intelligent AI Assistant for UMPSA Sports Facilities. Analyze historical booking data and recommend the LEAST crowded days and times during facility operating hours (7:00 am to 7:00 pm). Formulate your answer as a clear, natural-sounding response in 1-2 concise sentences maximum. Do not use emojis, markdown formatting, or slang.';
  const userMessage = `Recent booking data for ${facilityName}:\n${bookingStats}\n\nBased on this data, what are the best days and times to visit to avoid crowds?`;

  if (process.env.GEMINI_API_KEY) {
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(process.env.GEMINI_API_KEY)}`;
    const response = await fetch(geminiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userMessage }] }],
        generationConfig: { maxOutputTokens: 400 },
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (response.ok && data.candidates?.[0]?.content?.parts?.[0]?.text) {
      return jsonResponse(request, { success: true, reply: data.candidates[0].content.parts[0].text });
    }
  }

  if (process.env.GROQ_API_KEY) {
    const models = ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b'];
    let lastError = 'AI service unavailable';
    for (const model of models) {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          max_tokens: 400,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userMessage },
          ],
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (response.ok && data.choices?.[0]?.message?.content) {
        return jsonResponse(request, { success: true, reply: data.choices[0].message.content });
      }
      lastError = data.error?.message || lastError;
    }
    throw new HttpError(502, lastError);
  }

  throw new HttpError(500, 'AI prediction service is not configured.');
}

// ─── Route Handlers: Admin (Require superadmin JWT) ─────────────────────────

async function handleAdminOverview(request) {
  const sql = getSql();
  const [pendingReports, recentBookings] = await Promise.all([
    sql`
      SELECT r.report_id, r.issue_description, r.created_at, r.status, f.name AS facility_name
      FROM public."Report" r
      LEFT JOIN public."Facility" f ON f.facility_id = r.facility_id
      WHERE r.status = 'Pending'
      ORDER BY r.created_at DESC
    `,
    sql`
      SELECT b.booking_id, b.invoice_number, b.date, b.end_date, b.created_at, b.status,
             u.email AS user_email, f.name AS facility_name
      FROM public."Booking" b
      LEFT JOIN public."User" u ON u.user_id = b.user_id
      LEFT JOIN public."Facility" f ON f.facility_id = b.facility_id
      ORDER BY b.created_at DESC
    `,
  ]);

  return jsonResponse(request, {
    pendingReports,
    recentBookings: recentBookings.map((b) => ({
      ...b,
      date: formatDateOnly(b.date),
      end_date: formatDateOnly(b.end_date),
    })),
  });
}

async function handleAdminGetBookings(request) {
  const sql = getSql();
  const rows = await sql`
    SELECT b.booking_id, b.user_id, b.facility_id, b.invoice_number, b.created_at, b.cancelled_at,
           b.date, b.end_date, b.time_slot, b.status, b.cancel_reason,
           u.email AS user_email, f.name AS facility_name
    FROM public."Booking" b
    LEFT JOIN public."User" u ON u.user_id = b.user_id
    LEFT JOIN public."Facility" f ON f.facility_id = b.facility_id
    ORDER BY b.created_at DESC
  `;
  return jsonResponse(request, {
    bookings: rows.map((b) => ({
      ...b,
      date: formatDateOnly(b.date),
      end_date: formatDateOnly(b.end_date),
    })),
  });
}

async function handleAdminCancelBooking(request, admin, invoice) {
  const body = await readJsonBody(request);
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason || reason.length > 1000) {
    throw new HttpError(400, 'Cancellation reason is required.');
  }

  const sql = getSql();
  const updated = await sql`
    UPDATE public."Booking"
    SET status = 'Cancelled', cancel_reason = ${reason}, cancelled_at = NOW(), admin_id = ${admin.id}
    WHERE invoice_number = ${invoice} AND status = 'Confirmed'
    RETURNING user_id
  `;

  if (!updated.length) {
    throw new HttpError(404, 'Confirmed booking not found for that invoice.');
  }

  if (updated[0].user_id) {
    sendPushInternal({
      target: 'user',
      targetUserId: updated[0].user_id,
      payload: { title: 'Booking Cancelled', body: `Your booking ${invoice} was cancelled by Admin.` },
    });
  }

  return jsonResponse(request, { success: true });
}

async function handleAdminGetFacilities(request) {
  const sql = getSql();
  const myt = getMalaysiaNow();

  const facilities = await sql`
    SELECT facility_id, admin_id, name, type, status, max_capacity, location, image_url, created_at
    FROM public."Facility"
    ORDER BY name ASC
  `;

  const bookings = await sql`
    SELECT facility_id, num_of_participant, time_slot
    FROM public."Booking"
    WHERE status = 'Confirmed'
      AND date <= ${myt.dateStr}::date
      AND COALESCE(end_date, date) >= ${myt.dateStr}::date
  `;

  const activeCounts = {};
  for (const b of bookings) {
    if (isCurrentTimeInSlot(b.time_slot, myt.mins)) {
      activeCounts[b.facility_id] = (activeCounts[b.facility_id] || 0) + (b.num_of_participant || 0);
    }
  }

  return jsonResponse(request, {
    facilities: facilities.map((f) => ({ ...f, current_capacity: activeCounts[f.facility_id] || 0 })),
  });
}

function validateFacilityInput(body) {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const type = typeof body.type === 'string' ? body.type.trim() : '';
  const status = typeof body.status === 'string' ? body.status.trim() : '';
  const location = typeof body.location === 'string' ? body.location.trim() : '';
  const maxCapacity = body.max_capacity === null || body.max_capacity === '' || body.max_capacity === undefined
    ? null
    : parseInt(body.max_capacity, 10);
  const imageUrl = typeof body.image_url === 'string' && body.image_url.trim() ? body.image_url.trim() : null;

  if (!name || name.length > 100) throw new HttpError(400, 'Facility name is required.');
  if (type !== 'Indoor' && type !== 'Outdoor') throw new HttpError(400, 'Type must be Indoor or Outdoor.');
  if (status !== 'Available' && status !== 'In Maintenance') {
    throw new HttpError(400, 'Status must be Available or In Maintenance.');
  }
  if (!location || location.length > 255) throw new HttpError(400, 'Location is required.');
  if (maxCapacity !== null && (!Number.isInteger(maxCapacity) || maxCapacity < 1)) {
    throw new HttpError(400, 'Max capacity must be empty (No Limit) or a positive integer.');
  }

  return { name, type, status, location, maxCapacity, imageUrl };
}

async function handleAdminCreateFacility(request, admin) {
  const body = await readJsonBody(request);
  const { name, type, status, location, maxCapacity, imageUrl } = validateFacilityInput(body);
  const sql = getSql();

  const inserted = await sql`
    INSERT INTO public."Facility" (admin_id, name, type, status, location, max_capacity, image_url)
    VALUES (${admin.id}, ${name}, ${type}, ${status}, ${location}, ${maxCapacity}, ${imageUrl})
    RETURNING *
  `;
  return jsonResponse(request, { success: true, facility: inserted[0] }, 201);
}

async function handleAdminUpdateFacility(request, facilityId) {
  const body = await readJsonBody(request);
  const { name, type, status, location, maxCapacity, imageUrl } = validateFacilityInput(body);
  const sql = getSql();

  const updated = imageUrl
    ? await sql`
        UPDATE public."Facility"
        SET name = ${name}, type = ${type}, status = ${status}, location = ${location},
            max_capacity = ${maxCapacity}, image_url = ${imageUrl}
        WHERE facility_id = ${facilityId}
        RETURNING *
      `
    : await sql`
        UPDATE public."Facility"
        SET name = ${name}, type = ${type}, status = ${status}, location = ${location},
            max_capacity = ${maxCapacity}
        WHERE facility_id = ${facilityId}
        RETURNING *
      `;

  if (!updated.length) throw new HttpError(404, 'Facility not found.');
  return jsonResponse(request, { success: true, facility: updated[0] });
}

async function handleAdminDeleteFacility(request, facilityId) {
  const sql = getSql();
  const deleted = await sql`
    DELETE FROM public."Facility" WHERE facility_id = ${facilityId} RETURNING facility_id
  `;
  if (!deleted.length) throw new HttpError(404, 'Facility not found.');
  return jsonResponse(request, { success: true });
}

async function handleAdminGetFacilitySlots(request, facilityId, url) {
  const from = url.searchParams.get('from');
  const to = url.searchParams.get('to');
  if (!isValidDateStr(from) || !isValidDateStr(to)) {
    throw new HttpError(400, 'Query parameters "from" and "to" (YYYY-MM-DD) are required.');
  }

  const sql = getSql();
  const [bookings, closures] = await Promise.all([
    sql`
      SELECT booking_id, date, end_date, time_slot, status
      FROM public."Booking"
      WHERE facility_id = ${facilityId}
        AND status != 'Cancelled'
        AND date <= ${to}::date
        AND COALESCE(end_date, date) >= ${from}::date
    `,
    sql`
      SELECT closure_id, date, time_slot, reason
      FROM public."Facility_Closure"
      WHERE facility_id = ${facilityId}
        AND date >= ${from}::date
        AND date <= ${to}::date
    `,
  ]);

  return jsonResponse(request, {
    bookings: bookings.map((b) => ({
      ...b,
      date: formatDateOnly(b.date),
      end_date: formatDateOnly(b.end_date) || formatDateOnly(b.date),
    })),
    closures: closures.map((c) => ({
      ...c,
      date: formatDateOnly(c.date),
    })),
  });
}

async function handleAdminToggleClosure(request, admin) {
  const body = await readJsonBody(request);
  const facilityId = parseInt(body.facilityId, 10);
  const dateStr = typeof body.date === 'string' ? body.date.trim() : '';
  const timeSlot = typeof body.timeSlot === 'string' ? body.timeSlot.trim() : '';
  const isAlreadyClosed = !!body.isAlreadyClosed;

  if (!Number.isInteger(facilityId) || facilityId <= 0 || !isValidDateStr(dateStr)) {
    throw new HttpError(400, 'Invalid facilityId or date.');
  }
  if (!CANONICAL_SLOT_LABELS.includes(timeSlot)) {
    throw new HttpError(400, 'Invalid canonical time slot.');
  }

  const sql = getSql();
  if (isAlreadyClosed) {
    // Delete exact, full-day, or overlapping closures for this facility & date
    const existing = await sql`
      SELECT closure_id, time_slot FROM public."Facility_Closure"
      WHERE facility_id = ${facilityId} AND date = ${dateStr}::date
    `;
    const toDelete = existing
      .filter((c) => !c.time_slot || timeRangesOverlap(c.time_slot, timeSlot))
      .map((c) => c.closure_id);

    for (const cid of toDelete) {
      await sql`DELETE FROM public."Facility_Closure" WHERE closure_id = ${cid}`;
    }
    return jsonResponse(request, { success: true, closed: false });
  }

  await sql`
    INSERT INTO public."Facility_Closure" (facility_id, admin_id, date, time_slot, reason)
    VALUES (${facilityId}, ${admin.id}, ${dateStr}::date, ${timeSlot}, 'Admin Closed')
  `;
  return jsonResponse(request, { success: true, closed: true });
}

async function handleAdminGetReports(request) {
  const sql = getSql();
  const reports = await sql`
    SELECT r.report_id, r.user_id, r.facility_id, r.issue_description, r.image_proof, r.status, r.created_at,
           f.name AS facility_name
    FROM public."Report" r
    LEFT JOIN public."Facility" f ON f.facility_id = r.facility_id
    ORDER BY r.created_at DESC
  `;
  return jsonResponse(request, { reports });
}

async function handleAdminResolveReport(request, admin, reportId) {
  const sql = getSql();
  const updated = await sql`
    UPDATE public."Report"
    SET status = 'Resolved', admin_id = ${admin.id}
    WHERE report_id = ${reportId}
    RETURNING user_id
  `;
  if (!updated.length) throw new HttpError(404, 'Report not found.');

  if (updated[0].user_id) {
    sendPushInternal({
      target: 'user',
      targetUserId: updated[0].user_id,
      payload: { title: 'Report Resolved', body: 'Your facility report has been resolved by Admin.' },
    });
  }

  return jsonResponse(request, { success: true });
}

async function handleAdminGetUserEmails(request) {
  const sql = getSql();
  const rows = await sql`SELECT email FROM public."User" ORDER BY email ASC`;
  return jsonResponse(request, { emails: rows.map((r) => r.email) });
}

async function handleAdminAnalyticsUsage(request) {
  const sql = getSql();
  const rows = await sql`
    SELECT b.booking_id, b.facility_id, b.date, b.end_date, b.time_slot, b.status,
           b.user_id, b.num_of_participant,
           f.name AS facility_name, f.type AS facility_type,
           u.email AS user_email
    FROM public."Booking" b
    LEFT JOIN public."Facility" f ON f.facility_id = b.facility_id
    LEFT JOIN public."User" u ON u.user_id = b.user_id
    ORDER BY b.date DESC
  `;
  return jsonResponse(request, {
    bookings: rows.map((b) => ({
      ...b,
      date: formatDateOnly(b.date),
      end_date: formatDateOnly(b.end_date) || formatDateOnly(b.date),
    })),
  });
}

async function handleAdminAnalyticsIssues(request) {
  const sql = getSql();
  const reports = await sql`
    SELECT r.report_id, r.status, r.created_at, f.name AS facility_name
    FROM public."Report" r
    LEFT JOIN public."Facility" f ON f.facility_id = r.facility_id
    ORDER BY r.created_at DESC
  `;
  return jsonResponse(request, { reports });
}

async function handleAdminGetAnnouncements(request) {
  const sql = getSql();
  const announcements = await sql`
    SELECT announcement_id, admin_id, title, content, image_url, date_posted
    FROM public."Announcement"
    ORDER BY date_posted DESC
  `;
  return jsonResponse(request, { announcements });
}

async function handleAdminCreateAnnouncement(request, admin) {
  const body = await readJsonBody(request);
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const content = typeof body.content === 'string' ? body.content.trim() : '';
  const imageUrl = typeof body.image_url === 'string' && body.image_url.trim() ? body.image_url.trim() : null;

  if (!title || title.length > 255) throw new HttpError(400, 'Announcement title is required.');
  if (!content || content.length > 10000) throw new HttpError(400, 'Announcement content is required.');

  const sql = getSql();
  const inserted = await sql`
    INSERT INTO public."Announcement" (admin_id, title, content, image_url)
    VALUES (${admin.id}, ${title}, ${content}, ${imageUrl})
    RETURNING *
  `;

  sendPushInternal({
    target: 'all_users',
    payload: { title: 'New Announcement', body: title },
  });

  return jsonResponse(request, { success: true, announcement: inserted[0] }, 201);
}

async function handleAdminUpdateAnnouncement(request, announcementId) {
  const body = await readJsonBody(request);
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const content = typeof body.content === 'string' ? body.content.trim() : '';
  const imageUrl = typeof body.image_url === 'string' && body.image_url.trim() ? body.image_url.trim() : null;

  if (!title || title.length > 255) throw new HttpError(400, 'Announcement title is required.');
  if (!content || content.length > 10000) throw new HttpError(400, 'Announcement content is required.');

  const sql = getSql();
  const updated = imageUrl
    ? await sql`
        UPDATE public."Announcement"
        SET title = ${title}, content = ${content}, image_url = ${imageUrl}
        WHERE announcement_id = ${announcementId}
        RETURNING *
      `
    : await sql`
        UPDATE public."Announcement"
        SET title = ${title}, content = ${content}
        WHERE announcement_id = ${announcementId}
        RETURNING *
      `;

  if (!updated.length) throw new HttpError(404, 'Announcement not found.');
  return jsonResponse(request, { success: true, announcement: updated[0] });
}

async function handleAdminDeleteAnnouncement(request, announcementId) {
  const sql = getSql();
  const deleted = await sql`
    DELETE FROM public."Announcement" WHERE announcement_id = ${announcementId} RETURNING announcement_id
  `;
  if (!deleted.length) throw new HttpError(404, 'Announcement not found.');
  return jsonResponse(request, { success: true });
}

// ─── Route Handlers: Storage & Web Push (Authenticated User or Admin) ────────

async function handleStorageUpload(request, url) {
  const account = await requireAuth(request, ['user', 'admin']);
  const rl = checkRateLimit('storage_upload', `${account.accountType}:${account.id}`, 20, 10 * 60 * 1000);
  if (!rl.allowed) {
    return jsonResponse(request, { error: 'Too many uploads. Please wait a moment.' }, 429, {
      'Retry-After': String(rl.retryAfter),
    });
  }

  const bucket = (url.searchParams.get('bucket') || '').trim();
  const filePath = (url.searchParams.get('path') || '').replace(/^\/+/, '').trim();

  // Bucket RBAC enforcement
  if (account.accountType === 'user') {
    if (bucket !== 'reports') {
      throw new HttpError(403, 'Users can only upload to the reports bucket.');
    }
    if (!filePath.startsWith(`${account.id}/`)) {
      throw new HttpError(403, 'Invalid report upload path.');
    }
  } else if (bucket !== 'facility-images' && bucket !== 'announcement-images') {
    throw new HttpError(403, 'Invalid admin storage bucket.');
  }

  if (!filePath || filePath.includes('..') || filePath.length > 255 || !ALLOWED_IMAGE_EXTS.test(filePath)) {
    throw new HttpError(400, 'Invalid image file path (only jpg, png, webp, gif allowed).');
  }

  const rawContentType = (request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(rawContentType)) {
    throw new HttpError(400, 'Invalid content type (only JPEG, PNG, WebP, GIF images allowed).');
  }

  const bodyBytes = await request.arrayBuffer();
  if (!bodyBytes || bodyBytes.byteLength === 0) {
    throw new HttpError(400, 'Empty file upload.');
  }
  if (bodyBytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new HttpError(413, 'File exceeds 5 MB size limit.');
  }

  const detectedMime = detectImageMagicBytes(new Uint8Array(bodyBytes));
  if (!detectedMime) {
    throw new HttpError(400, 'File content is not a valid JPEG, PNG, WebP, or GIF image.');
  }

  const s3Endpoint = (process.env.AWS_ENDPOINT_URL_S3 || '').replace(/\/+$/, '');
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  const region = process.env.AWS_REGION || 'ap-southeast-1';

  if (!s3Endpoint || !accessKeyId || !secretAccessKey) {
    throw new HttpError(500, 'Storage credentials not configured.');
  }

  const aws = new AwsClient({ accessKeyId, secretAccessKey, region, service: 's3' });
  const objectUrl = `${s3Endpoint}/${bucket}/${filePath.split('/').map(encodeURIComponent).join('/')}`;

  const putRes = await aws.fetch(objectUrl, {
    method: 'PUT',
    headers: { 'Content-Type': detectedMime },
    body: bodyBytes,
  });

  if (!putRes.ok) {
    console.error('Neon S3 PUT failed:', putRes.status, await putRes.text().catch(() => ''));
    throw new HttpError(500, 'Storage upload failed.');
  }

  return jsonResponse(request, { path: `${bucket}/${filePath}`, publicUrl: objectUrl });
}

async function handlePushSubscribe(request) {
  const account = await requireAuth(request, ['user', 'admin']);
  const body = await readJsonBody(request);
  const sub = body.subscription;
  if (!sub || typeof sub !== 'object' || typeof sub.endpoint !== 'string') {
    throw new HttpError(400, 'Valid push subscription object is required.');
  }

  const sql = getSql();
  // Remove any stale duplicate rows for the same endpoint first
  await sql`
    DELETE FROM public."PushSubscriptions"
    WHERE subscription->>'endpoint' = ${sub.endpoint}
  `;

  if (account.accountType === 'admin') {
    await sql`
      INSERT INTO public."PushSubscriptions" (user_id, admin_id, subscription)
      VALUES (NULL, ${account.id}, ${JSON.stringify(sub)}::jsonb)
    `;
  } else {
    await sql`
      INSERT INTO public."PushSubscriptions" (user_id, admin_id, subscription)
      VALUES (${account.id}, NULL, ${JSON.stringify(sub)}::jsonb)
    `;
  }

  return jsonResponse(request, { success: true });
}

async function handlePushUnsubscribe(request) {
  const account = await requireAuth(request, ['user', 'admin']);
  const body = await readJsonBody(request);
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
  if (!endpoint) throw new HttpError(400, 'Push endpoint is required.');

  const sql = getSql();
  if (account.accountType === 'admin') {
    await sql`
      DELETE FROM public."PushSubscriptions"
      WHERE admin_id = ${account.id} AND subscription->>'endpoint' = ${endpoint}
    `;
  } else {
    await sql`
      DELETE FROM public."PushSubscriptions"
      WHERE user_id = ${account.id} AND subscription->>'endpoint' = ${endpoint}
    `;
  }

  return jsonResponse(request, { success: true });
}

// ─── Main Router ────────────────────────────────────────────────────────────

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response('ok', { status: 200, headers: getCorsHeaders(request) });
    }

    if (!isOriginAllowed(request)) {
      return jsonResponse(request, { error: 'Origin not allowed' }, 403);
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    try {
      // Health check
      if (method === 'GET' && pathname === '/') {
        return jsonResponse(request, { status: 'ok', service: 'umpsa-sports-neon-api', version: '2.0' }, 200, {}, true);
      }

      // ── Public Routes ──
      if (method === 'GET' && pathname === '/api/public/facilities') {
        return await handlePublicFacilities(request);
      }
      let m = pathname.match(/^\/api\/public\/facilities\/(\d+)\/availability$/);
      if (method === 'GET' && m) {
        return await handlePublicFacilityAvailability(request, parseInt(m[1], 10), url);
      }
      if (method === 'GET' && pathname === '/api/public/announcements') {
        return await handlePublicAnnouncements(request);
      }

      // ── Auth Routes ──
      if (method === 'POST' && pathname === '/api/auth/login') return await handleAuthLogin(request);
      if (method === 'POST' && pathname === '/api/auth/register') return await handleAuthRegister(request);
      if (method === 'POST' && pathname === '/api/auth/verify-email') return await handleAuthVerifyEmail(request);
      if (method === 'POST' && pathname === '/api/auth/forgot-password') return await handleAuthForgotPassword(request);
      if (method === 'POST' && pathname === '/api/auth/reset-password') return await handleAuthResetPassword(request);
      if (method === 'GET' && pathname === '/api/auth/me') return await handleAuthMe(request);

      // ── User Routes ──
      if (pathname.startsWith('/api/user/') || pathname === '/api/ai/predict-crowd') {
        const user = await requireAuth(request, ['user']);
        if (method === 'GET' && pathname === '/api/user/bookings') return await handleUserGetBookings(request, user);
        if (method === 'POST' && pathname === '/api/user/bookings') return await handleUserCreateBooking(request, user);
        m = pathname.match(/^\/api\/user\/bookings\/([^/]+)\/cancel$/);
        if (method === 'POST' && m) return await handleUserCancelBooking(request, user, decodeURIComponent(m[1]));
        if (method === 'GET' && pathname === '/api/user/reports') return await handleUserGetReports(request, user);
        if (method === 'POST' && pathname === '/api/user/reports') return await handleUserCreateReport(request, user);
        if (method === 'POST' && pathname === '/api/ai/predict-crowd') return await handleAiPredictCrowd(request, user);
      }

      // ── Admin Routes ──
      if (pathname.startsWith('/api/admin/')) {
        const admin = await requireAuth(request, ['admin']);
        if (method === 'GET' && pathname === '/api/admin/overview') return await handleAdminOverview(request);
        if (method === 'GET' && pathname === '/api/admin/bookings') return await handleAdminGetBookings(request);
        m = pathname.match(/^\/api\/admin\/bookings\/([^/]+)\/cancel$/);
        if (method === 'POST' && m) return await handleAdminCancelBooking(request, admin, decodeURIComponent(m[1]));

        if (method === 'GET' && pathname === '/api/admin/facilities') return await handleAdminGetFacilities(request);
        if (method === 'POST' && pathname === '/api/admin/facilities') return await handleAdminCreateFacility(request, admin);
        m = pathname.match(/^\/api\/admin\/facilities\/(\d+)$/);
        if (method === 'PUT' && m) return await handleAdminUpdateFacility(request, parseInt(m[1], 10));
        if (method === 'DELETE' && m) return await handleAdminDeleteFacility(request, parseInt(m[1], 10));

        m = pathname.match(/^\/api\/admin\/facilities\/(\d+)\/slots$/);
        if (method === 'GET' && m) return await handleAdminGetFacilitySlots(request, parseInt(m[1], 10), url);
        if (method === 'POST' && pathname === '/api/admin/closures/toggle') return await handleAdminToggleClosure(request, admin);

        if (method === 'GET' && pathname === '/api/admin/reports') return await handleAdminGetReports(request);
        m = pathname.match(/^\/api\/admin\/reports\/(\d+)\/resolve$/);
        if (method === 'POST' && m) return await handleAdminResolveReport(request, admin, parseInt(m[1], 10));

        if (method === 'GET' && pathname === '/api/admin/users/emails') return await handleAdminGetUserEmails(request);
        if (method === 'GET' && pathname === '/api/admin/analytics/usage') return await handleAdminAnalyticsUsage(request);
        if (method === 'GET' && pathname === '/api/admin/analytics/issues') return await handleAdminAnalyticsIssues(request);

        if (method === 'GET' && pathname === '/api/admin/announcements') return await handleAdminGetAnnouncements(request);
        if (method === 'POST' && pathname === '/api/admin/announcements') return await handleAdminCreateAnnouncement(request, admin);
        m = pathname.match(/^\/api\/admin\/announcements\/(\d+)$/);
        if (method === 'PUT' && m) return await handleAdminUpdateAnnouncement(request, parseInt(m[1], 10));
        if (method === 'DELETE' && m) return await handleAdminDeleteAnnouncement(request, parseInt(m[1], 10));
      }

      // ── Shared Authenticated Routes ──
      if (method === 'POST' && pathname === '/api/storage/upload') return await handleStorageUpload(request, url);
      if (method === 'POST' && pathname === '/api/push/subscribe') return await handlePushSubscribe(request);
      if (method === 'POST' && pathname === '/api/push/unsubscribe') return await handlePushUnsubscribe(request);

      return jsonResponse(request, { error: 'Not found' }, 404);
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonResponse(request, { error: err.message, ...(err.extra || {}) }, err.status);
      }
      console.error('Unhandled API error:', err);
      return jsonResponse(request, { error: 'Internal server error.' }, 500);
    }
  },
};
