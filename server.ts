import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import WebSocket, { WebSocketServer } from 'ws';

dotenv.config();

type PlanId = 'trial' | 'monthly' | 'annual';
type CodeStatus = 'active' | 'expired' | 'revoked';

interface SubscriptionPlanConfig {
  id: PlanId;
  name: string;
  subtitle?: string;
  price: number;
  periodLabel: string;
  defaultDays: number;
  features: string[];
}

interface AcademicCodeRecord {
  id: string;
  code: string;
  studentName: string;
  planId: PlanId;
  planName: string;
  createdAt: string;
  expiresAt: string;
  revoked: boolean;
  bound_device_id?: string | null;
}

interface AdminCredential {
  salt: string;
  hash: string;
}

interface StoreSettings {
  whatsappNumber: string;
  plans: SubscriptionPlanConfig[];
}

type MarketDataProvider = 'twelvedata' | 'alphavantage' | 'polygon';
type MarketConnectionStatus = 'live' | 'reconnecting' | 'delayed' | 'closed' | 'demo' | 'error';

interface MarketCandle {
  id: number;
  timestamp: number;
  label: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface MarketDataStoreConfig {
  provider: MarketDataProvider;
  apiKey: string;
}

interface AcademyStore {
  adminCredential: AdminCredential | null;
  settings: StoreSettings;
  codes: AcademicCodeRecord[];
  marketData: MarketDataStoreConfig;
}

interface AdminSession {
  expiresAt: number;
}

interface StudentSession {
  codeId: string;
  code: string;
  deviceId: string;
  expiresAt: number;
}

const DEFAULT_PLANS: SubscriptionPlanConfig[] = [
  {
    id: 'trial',
    name: 'الباقة الأولى',
    subtitle: 'تجريبية / أسبوعية',
    price: 5,
    periodLabel: 'أسبوعياً',
    defaultDays: 7,
    features: [
      'وصول كامل للشارت والإشارات المباشرة لتجربة الأكاديمية',
      'تغطية جميع الفريمات (M5 حتى D1)',
      'نقاط الدخول ووقف الخسارة والأهداف لحظياً',
      'دعم فني مباشر عبر واتساب',
    ],
  },
  {
    id: 'monthly',
    name: 'الباقة الشهرية',
    subtitle: 'الأكثر اختياراً',
    price: 29,
    periodLabel: 'شهرياً',
    defaultDays: 30,
    features: [
      'وصول مستمر لإشارة الأكاديمية والشارت اللحظي',
      'تحديث بالثانية لخط الاتجاه الذكي والتنبيهات',
      'سجل الإشارات والتحليلات والتقارير',
      'أولوية في الدعم الفني عبر واتساب',
    ],
  },
  {
    id: 'annual',
    name: 'الباقة السنوية',
    subtitle: 'أفضل توفير',
    price: 199,
    periodLabel: 'سنوياً',
    defaultDays: 365,
    features: [
      'أفضل قيمة للاشتراك المستمر طوال العام',
      'وصول غير محدود للشارت المباشر والتنبيهات',
      'تحديثات الأكاديمية المستقبلية مشمولة تلقائياً',
      'دعم مباشر ذو أولوية عالية عبر واتساب',
    ],
  },
];

const DEFAULT_STORE: AcademyStore = {
  adminCredential: null,
  settings: {
    whatsappNumber: '9647762836354',
    plans: DEFAULT_PLANS,
  },
  codes: [],
  marketData: {
    provider: 'twelvedata',
    apiKey: '',
  },
};

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_PATH = path.resolve(DATA_DIR, 'academy-store.json');

function ensureStoreFile(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(STORE_PATH)) {
    writeStore(DEFAULT_STORE);
  }
}

function readStore(): AcademyStore {
  ensureStoreFile();
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<AcademyStore>;
    const whatsapp =
      typeof parsed.settings?.whatsappNumber === 'string'
        ? parsed.settings.whatsappNumber.replace(/\D/g, '') || '9647762836354'
        : '9647762836354';

    const storedPlans = Array.isArray(parsed.settings?.plans) ? parsed.settings.plans : [];
    const hasCurrentIds =
      storedPlans.length === 3 &&
      storedPlans.some((p) => p.id === 'trial') &&
      storedPlans.some((p) => p.id === 'monthly') &&
      storedPlans.some((p) => p.id === 'annual');

    const plans = hasCurrentIds
      ? DEFAULT_PLANS.map((fallback) => {
          const match = storedPlans.find((p) => p.id === fallback.id);
          if (!match) return fallback;
          return {
            ...fallback,
            name:
              typeof match.name === 'string' && match.name.trim()
                ? match.name.trim().slice(0, 60)
                : fallback.name,
            subtitle:
              typeof match.subtitle === 'string'
                ? match.subtitle.trim().slice(0, 60)
                : fallback.subtitle,
            periodLabel:
              typeof match.periodLabel === 'string' && match.periodLabel.trim()
                ? match.periodLabel.trim().slice(0, 40)
                : fallback.periodLabel,
            price:
              typeof match.price === 'number' && Number.isFinite(match.price) && match.price > 0
                ? match.price
                : fallback.price,
            defaultDays:
              typeof match.defaultDays === 'number' &&
              Number.isInteger(match.defaultDays) &&
              match.defaultDays >= 1 &&
              match.defaultDays <= 3650
                ? match.defaultDays
                : fallback.defaultDays,
          };
        })
      : DEFAULT_PLANS;

    const rawProvider = parsed.marketData?.provider;
    const provider: MarketDataProvider =
      rawProvider === 'alphavantage' || rawProvider === 'polygon' || rawProvider === 'twelvedata'
        ? rawProvider
        : 'twelvedata';

    return {
      adminCredential:
        parsed.adminCredential &&
        typeof parsed.adminCredential.salt === 'string' &&
        typeof parsed.adminCredential.hash === 'string'
          ? parsed.adminCredential
          : null,
      settings: { whatsappNumber: whatsapp, plans },
      codes: Array.isArray(parsed.codes) ? parsed.codes : [],
      marketData: {
        provider,
        apiKey: typeof parsed.marketData?.apiKey === 'string' ? parsed.marketData.apiKey.trim() : '',
      },
    };
  } catch {
    return structuredClone(DEFAULT_STORE);
  }
}

function writeStore(store: AcademyStore): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpPath = `${STORE_PATH}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmpPath, STORE_PATH);
}

function hashPassword(password: string, existingSalt?: string): AdminCredential {
  const salt = existingSalt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPasswordHash(password: string, credential: AdminCredential): boolean {
  const candidate = crypto.scryptSync(password, credential.salt, 64);
  const stored = Buffer.from(credential.hash, 'hex');
  if (candidate.length !== stored.length) return false;
  return crypto.timingSafeEqual(candidate, stored);
}

function verifyEnvPassword(password: string, envPass: string): boolean {
  const a = Buffer.from(password, 'utf8');
  const b = Buffer.from(envPass, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function computeCodeStatus(record: AcademicCodeRecord): CodeStatus {
  if (record.revoked) return 'revoked';
  if (new Date(record.expiresAt).getTime() <= Date.now()) return 'expired';
  return 'active';
}

const DEVICE_ID_REGEX = /^[a-zA-Z0-9_-]{16,128}$/;
const DEVICE_MISMATCH_MESSAGE =
  'هذا الكود مفعّل على جهاز آخر، لا يمكن استخدامه على أكثر من جهاز.';

function normalizeDeviceId(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!DEVICE_ID_REGEX.test(trimmed)) return null;
  return trimmed;
}

function deviceIdsMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function formatPublicCode(record: AcademicCodeRecord, includeDevicePreview = false) {
  const boundId =
    typeof record.bound_device_id === 'string' && record.bound_device_id.trim()
      ? record.bound_device_id.trim()
      : null;
  const preview =
    includeDevicePreview && boundId
      ? `••••${boundId.replace(/[^a-zA-Z0-9]/g, '').slice(-6).toUpperCase()}`
      : null;
  return {
    id: record.id,
    code: record.code,
    studentName: record.studentName,
    planId: record.planId,
    planName: record.planName,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    revoked: record.revoked,
    status: computeCodeStatus(record),
    deviceBound: Boolean(boundId),
    ...(includeDevicePreview ? { boundDevicePreview: preview } : {}),
  };
}

function generateUniqueCode(existing: AcademicCodeRecord[]): string {
  const existingSet = new Set(existing.map((c) => c.code.toUpperCase()));
  for (let attempt = 0; attempt < 100; attempt++) {
    const num = crypto.randomInt(1000, 9999);
    const candidate = `XAU-${num}`;
    if (!existingSet.has(candidate)) return candidate;
  }
  return `XAU-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token || null;
}

const adminSessions = new Map<string, AdminSession>();
const studentSessions = new Map<string, StudentSession>();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function cleanupExpiredSessions(): void {
  const now = Date.now();
  for (const [token, sess] of adminSessions.entries()) {
    if (sess.expiresAt <= now) adminSessions.delete(token);
  }
  for (const [token, sess] of studentSessions.entries()) {
    if (sess.expiresAt <= now) studentSessions.delete(token);
  }
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  cleanupExpiredSessions();
  const token = extractBearerToken(req);
  if (!token || !adminSessions.has(token)) {
    res.status(401).json({ error: 'يرجى تسجيل الدخول بصلاحية المدير أولاً.' });
    return;
  }
  next();
}

function getEnvAdminPassword(): string {
  return (process.env.ADMIN_PASSWORD || '').trim();
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

// Public settings endpoint (never exposes secrets or codes)
app.get('/api/settings', (_req: Request, res: Response) => {
  const store = readStore();
  res.json(store.settings);
});

// Admin auth status
app.get('/api/admin/status', (req: Request, res: Response) => {
  cleanupExpiredSessions();
  const store = readStore();
  const envPass = getEnvAdminPassword();
  const token = extractBearerToken(req);
  res.json({
    envManaged: envPass.length > 0,
    configured: envPass.length > 0 || store.adminCredential !== null,
    authenticated: token !== null && adminSessions.has(token),
  });
});

// First-run admin password setup (locked once claimed or env password is set)
app.post('/api/admin/setup', (req: Request, res: Response) => {
  const envPass = getEnvAdminPassword();
  if (envPass.length > 0) {
    res.status(409).json({ error: 'كلمة مرور المدير مضبوطة مسبقاً عبر إعدادات الخادم.' });
    return;
  }
  const store = readStore();
  if (store.adminCredential !== null) {
    res.status(409).json({ error: 'تم إعداد كلمة مرور المدير مسبقاً.' });
    return;
  }
  const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
  if (password.length < 6 || password.length > 128) {
    res.status(400).json({ error: 'يجب أن تتكون كلمة المرور من 6 أحرف على الأقل.' });
    return;
  }

  store.adminCredential = hashPassword(password);
  writeStore(store);

  const token = crypto.randomBytes(32).toString('hex');
  adminSessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS });
  res.status(201).json({ token, configured: true });
});

// Admin login
app.post('/api/admin/login', (req: Request, res: Response) => {
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!password) {
    res.status(400).json({ error: 'يرجى إدخال كلمة المرور.' });
    return;
  }

  const envPass = getEnvAdminPassword();
  const store = readStore();

  let valid = false;
  if (envPass.length > 0) {
    valid = verifyEnvPassword(password, envPass);
  } else if (store.adminCredential !== null) {
    valid = verifyPasswordHash(password, store.adminCredential);
  } else {
    res.status(409).json({ error: 'لم يتم إعداد كلمة مرور المدير بعد.' });
    return;
  }

  if (!valid) {
    res.status(401).json({ error: 'كلمة مرور المدير غير صحيحة.' });
    return;
  }

  const token = crypto.randomBytes(32).toString('hex');
  adminSessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS });
  res.json({ token });
});

// Admin logout
app.post('/api/admin/logout', (req: Request, res: Response) => {
  const token = extractBearerToken(req);
  if (token) adminSessions.delete(token);
  res.json({ ok: true });
});

// Student code verification (enforces single-device binding)
app.post('/api/student/verify-code', (req: Request, res: Response) => {
  cleanupExpiredSessions();
  const rawCode = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : '';
  if (!rawCode || rawCode.length > 24) {
    res.status(400).json({ error: 'يرجى إدخال كود أكاديمي صحيح.' });
    return;
  }

  const deviceId = normalizeDeviceId(req.body?.deviceId);
  if (!deviceId) {
    res.status(400).json({ error: 'تعذر التحقق من معرّف الجهاز. يرجى إعادة فتح التطبيق والمحاولة مجدداً.' });
    return;
  }

  const store = readStore();
  const record = store.codes.find((c) => c.code.toUpperCase() === rawCode);
  if (!record) {
    res.status(404).json({ error: 'الكود الأكاديمي غير مسجل أو غير صحيح.' });
    return;
  }

  const status = computeCodeStatus(record);
  if (status === 'revoked') {
    res.status(403).json({ error: 'هذا الكود موقوف حالياً من قِبل الإدارة.' });
    return;
  }
  if (status === 'expired') {
    res.status(403).json({ error: 'انتهت صلاحية هذا الكود. يرجى تجديد الاشتراك عبر واتساب.' });
    return;
  }

  const existingBound =
    typeof record.bound_device_id === 'string' && record.bound_device_id.trim()
      ? record.bound_device_id.trim()
      : null;

  if (!existingBound) {
    // First device to activate this code: bind permanently until admin resets
    record.bound_device_id = deviceId;
    writeStore(store);
  } else if (!deviceIdsMatch(existingBound, deviceId)) {
    res.status(403).json({ error: DEVICE_MISMATCH_MESSAGE });
    return;
  }

  const token = crypto.randomBytes(32).toString('hex');
  studentSessions.set(token, {
    codeId: record.id,
    code: record.code,
    deviceId,
    expiresAt: Math.min(Date.now() + SESSION_TTL_MS, new Date(record.expiresAt).getTime()),
  });

  res.json({
    token,
    student: formatPublicCode(record),
  });
});

// Student live session verification (checks revocation, expiry, and device binding)
app.get('/api/student/session', (req: Request, res: Response) => {
  cleanupExpiredSessions();
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'غير مصرح.' });
    return;
  }
  const session = studentSessions.get(token);
  if (!session) {
    res.status(401).json({ error: 'انتهت الجلسة.' });
    return;
  }

  const store = readStore();
  const record = store.codes.find((c) => c.id === session.codeId);
  if (!record || computeCodeStatus(record) !== 'active') {
    studentSessions.delete(token);
    res.status(403).json({ error: 'انتهت صلاحية الكود أو تم إيقافه.' });
    return;
  }

  const headerDeviceId = normalizeDeviceId(req.headers['x-device-id']);
  const boundId =
    typeof record.bound_device_id === 'string' && record.bound_device_id.trim()
      ? record.bound_device_id.trim()
      : null;

  if (boundId) {
    if (!deviceIdsMatch(boundId, session.deviceId)) {
      studentSessions.delete(token);
      res.status(403).json({ error: DEVICE_MISMATCH_MESSAGE });
      return;
    }
    if (headerDeviceId && !deviceIdsMatch(boundId, headerDeviceId)) {
      studentSessions.delete(token);
      res.status(403).json({ error: DEVICE_MISMATCH_MESSAGE });
      return;
    }
  } else {
    // Admin reset device binding — return 403 so old device logs out and does not auto-rebind
    studentSessions.delete(token);
    res.status(403).json({
      error: 'تم فك ارتباط هذا الجهاز من قِبل الإدارة. يرجى إعادة إدخال الكود الأكاديمي.',
      reason: 'device_reset',
    });
    return;
  }

  res.json({ student: formatPublicCode(record) });
});

app.post('/api/student/logout', (req: Request, res: Response) => {
  const token = extractBearerToken(req);
  if (token) studentSessions.delete(token);
  res.json({ ok: true });
});

// Admin: list codes
app.get('/api/admin/codes', requireAdmin, (_req: Request, res: Response) => {
  const store = readStore();
  const list = store.codes
    .map((c) => formatPublicCode(c, true))
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  res.json({ codes: list });
});

// Admin: create new code
app.post('/api/admin/codes', requireAdmin, (req: Request, res: Response) => {
  const studentName =
    typeof req.body?.studentName === 'string' ? req.body.studentName.trim() : '';
  const planId = req.body?.planId as PlanId;
  const days = Number(req.body?.days);

  if (!studentName || studentName.length > 80) {
    res.status(400).json({ error: 'يرجى إدخال اسم الطالب (بحد أقصى 80 حرفاً).' });
    return;
  }
  if (planId !== 'trial' && planId !== 'monthly' && planId !== 'annual') {
    res.status(400).json({ error: 'يرجى اختيار باقة صحيحة.' });
    return;
  }
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    res.status(400).json({ error: 'مدة الصلاحية يجب أن تكون بين 1 و 3650 يوماً.' });
    return;
  }

  const store = readStore();
  const plan = store.settings.plans.find((p) => p.id === planId) ?? DEFAULT_PLANS[0];
  const now = new Date();
  const expires = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

  const record: AcademicCodeRecord = {
    id: crypto.randomUUID(),
    code: generateUniqueCode(store.codes),
    studentName,
    planId,
    planName: plan.name,
    createdAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    revoked: false,
    bound_device_id: null,
  };

  store.codes.unshift(record);
  writeStore(store);
  res.status(201).json({ code: formatPublicCode(record, true) });
});

// Admin: toggle revoked / update student name
app.patch('/api/admin/codes/:id', requireAdmin, (req: Request, res: Response) => {
  const id = String(req.params.id);
  const store = readStore();
  const record = store.codes.find((c) => c.id === id);
  if (!record) {
    res.status(404).json({ error: 'الكود غير موجود.' });
    return;
  }

  if (typeof req.body?.revoked === 'boolean') {
    record.revoked = req.body.revoked;
    if (record.revoked) {
      for (const [token, sess] of studentSessions.entries()) {
        if (sess.codeId === record.id) studentSessions.delete(token);
      }
    }
  }
  if (typeof req.body?.studentName === 'string' && req.body.studentName.trim()) {
    record.studentName = req.body.studentName.trim().slice(0, 80);
  }

  writeStore(store);
  res.json({ code: formatPublicCode(record, true) });
});

// Admin: reset bound device so student can log in from a new device
app.post('/api/admin/codes/:id/reset-device', requireAdmin, (req: Request, res: Response) => {
  const id = String(req.params.id);
  const store = readStore();
  const record = store.codes.find((c) => c.id === id);
  if (!record) {
    res.status(404).json({ error: 'الكود غير موجود.' });
    return;
  }

  record.bound_device_id = null;
  writeStore(store);
  for (const [token, sess] of studentSessions.entries()) {
    if (sess.codeId === record.id) studentSessions.delete(token);
  }
  res.json({ code: formatPublicCode(record, true) });
});

// Admin: renew code duration
app.post('/api/admin/codes/:id/renew', requireAdmin, (req: Request, res: Response) => {
  const id = String(req.params.id);
  const days = Number(req.body?.days);
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    res.status(400).json({ error: 'مدة التجديد يجب أن تكون بين 1 و 3650 يوماً.' });
    return;
  }

  const store = readStore();
  const record = store.codes.find((c) => c.id === id);
  if (!record) {
    res.status(404).json({ error: 'الكود غير موجود.' });
    return;
  }

  const baseTime = Math.max(Date.now(), new Date(record.expiresAt).getTime());
  record.expiresAt = new Date(baseTime + days * 24 * 60 * 60 * 1000).toISOString();
  record.revoked = false;
  writeStore(store);
  res.json({ code: formatPublicCode(record, true) });
});

// Admin: delete code
app.delete('/api/admin/codes/:id', requireAdmin, (req: Request, res: Response) => {
  const id = String(req.params.id);
  const store = readStore();
  const idx = store.codes.findIndex((c) => c.id === id);
  if (idx === -1) {
    res.status(404).json({ error: 'الكود غير موجود.' });
    return;
  }

  store.codes.splice(idx, 1);
  writeStore(store);
  for (const [token, sess] of studentSessions.entries()) {
    if (sess.codeId === id) studentSessions.delete(token);
  }
  res.json({ ok: true });
});

// Admin: update WhatsApp number and editable plan details (name, subtitle, price, period, duration)
app.put('/api/admin/settings', requireAdmin, (req: Request, res: Response) => {
  const store = readStore();
  const rawWhatsapp =
    typeof req.body?.whatsappNumber === 'string' ? req.body.whatsappNumber : '';
  const digits = rawWhatsapp.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 18) {
    res.status(400).json({ error: 'يرجى إدخال رقم واتساب دولي صحيح.' });
    return;
  }

  const incomingPlans = Array.isArray(req.body?.plans)
    ? (req.body.plans as Partial<SubscriptionPlanConfig>[])
    : [];
  const legacyPrices = req.body?.prices as Partial<Record<PlanId, number>> | undefined;

  const updatedPlans = store.settings.plans.map((plan) => {
    const patch = incomingPlans.find((p) => p.id === plan.id);
    const nextPrice =
      typeof patch?.price === 'number' && Number.isFinite(patch.price) && patch.price >= 1 && patch.price <= 100000
        ? Math.round(patch.price)
        : typeof legacyPrices?.[plan.id] === 'number' &&
          Number.isFinite(legacyPrices[plan.id]) &&
          (legacyPrices[plan.id] as number) >= 1
        ? Math.round(legacyPrices[plan.id] as number)
        : plan.price;
    const nextDays =
      typeof patch?.defaultDays === 'number' &&
      Number.isInteger(patch.defaultDays) &&
      patch.defaultDays >= 1 &&
      patch.defaultDays <= 3650
        ? patch.defaultDays
        : plan.defaultDays;
    const nextName =
      typeof patch?.name === 'string' && patch.name.trim()
        ? patch.name.trim().slice(0, 60)
        : plan.name;
    const nextSubtitle =
      typeof patch?.subtitle === 'string'
        ? patch.subtitle.trim().slice(0, 60)
        : plan.subtitle;
    const nextPeriod =
      typeof patch?.periodLabel === 'string' && patch.periodLabel.trim()
        ? patch.periodLabel.trim().slice(0, 40)
        : plan.periodLabel;

    return {
      ...plan,
      name: nextName,
      subtitle: nextSubtitle,
      price: nextPrice,
      defaultDays: nextDays,
      periodLabel: nextPeriod,
    };
  });

  store.settings = {
    whatsappNumber: digits,
    plans: updatedPlans,
  };
  writeStore(store);
  res.json({ settings: store.settings });
});

// Admin: change stored admin password
app.put('/api/admin/password', requireAdmin, (req: Request, res: Response) => {
  if (getEnvAdminPassword().length > 0) {
    res.status(409).json({ error: 'كلمة المرور تُدار حالياً عبر متغيرات بيئة الخادم (ADMIN_PASSWORD).' });
    return;
  }
  const currentPassword =
    typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  const newPassword =
    typeof req.body?.newPassword === 'string' ? req.body.newPassword.trim() : '';

  if (newPassword.length < 6 || newPassword.length > 128) {
    res.status(400).json({ error: 'كلمة المرور الجديدة يجب أن تكون 6 أحرف على الأقل.' });
    return;
  }

  const store = readStore();
  if (!store.adminCredential || !verifyPasswordHash(currentPassword, store.adminCredential)) {
    res.status(401).json({ error: 'كلمة المرور الحالية غير صحيحة.' });
    return;
  }

  store.adminCredential = hashPassword(newPassword);
  writeStore(store);
  res.json({ ok: true });
});

// ============================================================================
// Real-Time XAUUSD Market Data Proxy (Twelve Data / Alpha Vantage / Polygon)
// ============================================================================

type TimeframeKey = 'M1' | 'M2' | 'M3' | 'M5' | 'M15' | 'H1' | 'H4' | 'D1';
type AssetSymbolKey =
  | 'XAUUSD'
  | 'BTCUSD'
  | 'EURUSD'
  | 'GBPUSD'
  | 'USDJPY'
  | 'ETHUSD'
  | 'XAGUSD';

interface ServerAssetConfig {
  symbol: AssetSymbolKey;
  twelveDataSymbol: string;
  avKind: 'fx' | 'crypto';
  avFrom: string;
  avTo: string;
  polygonTicker: string;
  decimals: number;
  is24x7: boolean;
  fallbackPrice: number;
}

const SUPPORTED_MARKET_ASSETS: Record<AssetSymbolKey, ServerAssetConfig> = {
  XAUUSD: {
    symbol: 'XAUUSD',
    twelveDataSymbol: 'XAU/USD',
    avKind: 'fx',
    avFrom: 'XAU',
    avTo: 'USD',
    polygonTicker: 'C:XAUUSD',
    decimals: 2,
    is24x7: false,
    fallbackPrice: 0,
  },
  BTCUSD: {
    symbol: 'BTCUSD',
    twelveDataSymbol: 'BTC/USD',
    avKind: 'crypto',
    avFrom: 'BTC',
    avTo: 'USD',
    polygonTicker: 'X:BTCUSD',
    decimals: 2,
    is24x7: true,
    fallbackPrice: 96420.5,
  },
  EURUSD: {
    symbol: 'EURUSD',
    twelveDataSymbol: 'EUR/USD',
    avKind: 'fx',
    avFrom: 'EUR',
    avTo: 'USD',
    polygonTicker: 'C:EURUSD',
    decimals: 5,
    is24x7: false,
    fallbackPrice: 1.0542,
  },
  GBPUSD: {
    symbol: 'GBPUSD',
    twelveDataSymbol: 'GBP/USD',
    avKind: 'fx',
    avFrom: 'GBP',
    avTo: 'USD',
    polygonTicker: 'C:GBPUSD',
    decimals: 5,
    is24x7: false,
    fallbackPrice: 1.2648,
  },
  USDJPY: {
    symbol: 'USDJPY',
    twelveDataSymbol: 'USD/JPY',
    avKind: 'fx',
    avFrom: 'USD',
    avTo: 'JPY',
    polygonTicker: 'C:USDJPY',
    decimals: 3,
    is24x7: false,
    fallbackPrice: 153.62,
  },
  ETHUSD: {
    symbol: 'ETHUSD',
    twelveDataSymbol: 'ETH/USD',
    avKind: 'crypto',
    avFrom: 'ETH',
    avTo: 'USD',
    polygonTicker: 'X:ETHUSD',
    decimals: 2,
    is24x7: true,
    fallbackPrice: 3425.8,
  },
  XAGUSD: {
    symbol: 'XAGUSD',
    twelveDataSymbol: 'XAG/USD',
    avKind: 'fx',
    avFrom: 'XAG',
    avTo: 'USD',
    polygonTicker: 'C:XAGUSD',
    decimals: 3,
    is24x7: false,
    fallbackPrice: 30.84,
  },
};

interface CachedMarketPayload {
  fetchedAt: number;
  candles: MarketCandle[];
  price: number;
  provider: MarketDataProvider;
}

const marketCache = new Map<string, CachedMarketPayload>();
const MARKET_CACHE_TTL_MS = 45000;
const lastKnownQuotes = new Map<
  AssetSymbolKey,
  {
    price: number;
    timestamp: number;
    source: 'primary_ws' | 'fallback_ws' | 'primary_rest' | 'fallback_rest';
    feedLabel: string;
  }
>();

interface ConnectedMarketClient {
  ws: WebSocket;
  symbol: AssetSymbolKey;
}

const marketClients = new Set<ConnectedMarketClient>();
let twelveDataWs: WebSocket | null = null;
let twelveDataWsKey = '';
let twelveDataSubscribedSet = new Set<AssetSymbolKey>();
let twelveDataReconnectTimer: NodeJS.Timeout | null = null;
let twelveDataHeartbeatTimer: NodeJS.Timeout | null = null;
let twelveDataBackoffMs = 2000;

let coinbaseWs: WebSocket | null = null;
let coinbaseReconnectTimer: NodeJS.Timeout | null = null;
let coinbaseBackoffMs = 2000;

const DERIV_CORE_WS_URL = 'wss://api.derivws.com/trading/v1/options/ws/public';
const DERIV_CORE_SYMBOL_MAP: Partial<Record<AssetSymbolKey, string>> = {
  XAUUSD: 'frxXAUUSD',
  XAGUSD: 'frxXAGUSD',
  EURUSD: 'frxEURUSD',
  GBPUSD: 'frxGBPUSD',
  USDJPY: 'frxUSDJPY',
};
const DERIV_CODE_TO_CORE: Record<string, AssetSymbolKey> = {
  frxXAUUSD: 'XAUUSD',
  frxXAGUSD: 'XAGUSD',
  frxEURUSD: 'EURUSD',
  frxGBPUSD: 'GBPUSD',
  frxUSDJPY: 'USDJPY',
};
const DERIV_GRANULARITY_MAP: Record<TimeframeKey, number> = {
  M1: 60,
  M2: 120,
  M3: 180,
  M5: 300,
  M15: 900,
  H1: 3600,
  H4: 14400,
  D1: 86400,
};

let derivCoreWs: WebSocket | null = null;
let derivCoreReconnectTimer: NodeJS.Timeout | null = null;
let derivCoreHeartbeatTimer: NodeJS.Timeout | null = null;
let derivCoreSubscribedSet = new Set<AssetSymbolKey>();
let derivCoreBackoffMs = 1500;
const derivCoreCandlesCache = new Map<
  string,
  { fetchedAt: number; candles: MarketCandle[]; price: number }
>();

let fallbackPollTimer: NodeJS.Timeout | null = null;
let fallbackPollInFlight = false;

function normalizeTimeframe(raw: unknown): TimeframeKey {
  if (
    raw === 'M1' ||
    raw === 'M2' ||
    raw === 'M3' ||
    raw === 'M5' ||
    raw === 'M15' ||
    raw === 'H1' ||
    raw === 'H4' ||
    raw === 'D1'
  ) {
    return raw;
  }
  return 'M15';
}

const HISTORY_BARS = 200;

function aggregateMinuteCandles(
  candles: MarketCandle[],
  bucketMinutes: number,
  timeframe: TimeframeKey,
  decimals: number
): MarketCandle[] {
  const deduped = new Map<number, MarketCandle>();
  const bucketMs = Math.max(1, bucketMinutes) * 60 * 1000;

  for (const c of candles) {
    const bucketTs = bucketMinutes > 1 ? Math.floor(c.timestamp / bucketMs) * bucketMs : c.timestamp;
    const existing = deduped.get(bucketTs);
    if (!existing) {
      deduped.set(bucketTs, {
        id: 0,
        timestamp: bucketTs,
        label: formatTsLabel(bucketTs, timeframe),
        open: Number(c.open.toFixed(decimals)),
        high: Number(c.high.toFixed(decimals)),
        low: Number(c.low.toFixed(decimals)),
        close: Number(c.close.toFixed(decimals)),
        volume: c.volume,
      });
    } else if (bucketMinutes > 1) {
      existing.high = Number(Math.max(existing.high, c.high).toFixed(decimals));
      existing.low = Number(Math.min(existing.low, c.low).toFixed(decimals));
      existing.close = Number(c.close.toFixed(decimals));
      existing.volume += c.volume;
    } else {
      deduped.set(bucketTs, {
        ...c,
        timestamp: bucketTs,
        label: formatTsLabel(bucketTs, timeframe),
        open: Number(c.open.toFixed(decimals)),
        high: Number(c.high.toFixed(decimals)),
        low: Number(c.low.toFixed(decimals)),
        close: Number(c.close.toFixed(decimals)),
      });
    }
  }

  return Array.from(deduped.values())
    .sort((a, b) => a.timestamp - b.timestamp)
    .slice(-HISTORY_BARS)
    .map((c, idx) => ({ ...c, id: idx + 1 }));
}

function normalizeAsset(raw: unknown): ServerAssetConfig {
  const key = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (key in SUPPORTED_MARKET_ASSETS) {
    return SUPPORTED_MARKET_ASSETS[key as AssetSymbolKey];
  }
  return SUPPORTED_MARKET_ASSETS.XAUUSD;
}

function normalizeProvider(raw: unknown): MarketDataProvider | null {
  if (raw === 'twelvedata' || raw === 'alphavantage' || raw === 'polygon') {
    return raw;
  }
  return null;
}

function isAssetMarketOpen(asset: ServerAssetConfig, date = new Date()): boolean {
  if (asset.is24x7) return true;
  const day = date.getUTCDay(); // 0=Sun, 5=Fri, 6=Sat
  const hour = date.getUTCHours();
  if (day === 6) return false; // Saturday closed
  if (day === 5 && hour >= 22) return false; // Friday after 22:00 UTC closed
  if (day === 0 && hour < 22) return false; // Sunday before 22:00 UTC closed
  return true;
}

function isGoldMarketOpen(date = new Date()): boolean {
  return isAssetMarketOpen(SUPPORTED_MARKET_ASSETS.XAUUSD, date);
}

function formatTsLabel(timestampMs: number, timeframe: TimeframeKey): string {
  const d = new Date(timestampMs);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  if (timeframe === 'D1') {
    return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  if (timeframe === 'H4' || timeframe === 'H1') {
    return `${String(d.getUTCDate()).padStart(2, '0')} ${hh}:${mm}`;
  }
  return `${hh}:${mm}`;
}

function getEffectiveMarketConfig(store: AcademyStore): {
  provider: MarketDataProvider;
  apiKey: string;
  envManaged: boolean;
} {
  const envKey = (process.env.MARKET_DATA_API_KEY || '').trim();
  const envProvider = normalizeProvider((process.env.MARKET_DATA_PROVIDER || '').trim().toLowerCase());
  if (envKey.length > 0) {
    return {
      provider: envProvider || store.marketData.provider || 'twelvedata',
      apiKey: envKey,
      envManaged: true,
    };
  }
  return {
    provider: store.marketData.provider || 'twelvedata',
    apiKey: (store.marketData.apiKey || '').trim(),
    envManaged: false,
  };
}

function maskApiKey(key: string): string | null {
  if (!key) return null;
  if (key.length <= 6) return '••••••';
  return `${key.slice(0, 3)}••••••${key.slice(-3)}`;
}
