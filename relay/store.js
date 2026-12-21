import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const PAIRING_TTL_MS = 10 * 60 * 1000;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export class StoreError extends Error {
  constructor(message, status = 400, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

export function normalizePairingCode(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function scryptHash(password, salt) {
  return crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$16384$${salt}$${scryptHash(password, salt)}`;
}

function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt' || parts[1] !== '16384') return false;
  const salt = parts[2];
  const expected = Buffer.from(parts[3], 'hex');
  const actual = Buffer.from(scryptHash(password, salt), 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

let dummyHash = null;

function dummyVerify(password) {
  if (!dummyHash) dummyHash = hashPassword('dapunterlee-dummy-password');
  verifyPassword(password, dummyHash);
}

export function validateCredentials(email, password) {
  const cleanEmail = normalizeEmail(email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || cleanEmail.length > 254) {
    throw new StoreError('Enter a valid email address', 400, 'INVALID_EMAIL');
  }
  const pass = String(password || '');
  if (pass.length < 8 || pass.length > 200) {
    throw new StoreError('Password must be between 8 and 200 characters', 400, 'INVALID_PASSWORD');
  }
  return { email: cleanEmail, password: pass };
}

function generatePairingCode() {
  let raw = '';
  for (let i = 0; i < 8; i++) raw += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

function publicUser(user) {
  return { id: user.id, email: user.email, createdAt: user.createdAt };
}

function publicDevice(device, online = false) {
  return {
    id: device.id,
    name: device.name,
    platform: device.platform || '',
    version: device.version || '',
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt || null,
    online: !!online,
  };
}

export class RelayStore {
  constructor(file) {
    this.file = file;
    this.data = { version: 1, users: [], sessions: [], devices: [], pairingCodes: [] };
    this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = {
        version: 1,
        users: Array.isArray(parsed.users) ? parsed.users : [],
        sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
        devices: Array.isArray(parsed.devices) ? parsed.devices : [],
        pairingCodes: Array.isArray(parsed.pairingCodes) ? parsed.pairingCodes : [],
      };
    } catch {
      this.data = { version: 1, users: [], sessions: [], devices: [], pairingCodes: [] };
    }
    if (this.cleanup()) this.save();
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmp, this.file);
    } catch {
      fs.copyFileSync(tmp, this.file);
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }

  cleanup() {
    const now = Date.now();
    const before = this.data.sessions.length + this.data.pairingCodes.length;
    this.data.sessions = this.data.sessions.filter((s) => s.expiresAt > now);
    this.data.pairingCodes = this.data.pairingCodes.filter((c) => c.expiresAt > now);
    return before !== this.data.sessions.length + this.data.pairingCodes.length;
  }

  registerUser(email, password) {
    const clean = validateCredentials(email, password);
    if (this.data.users.some((u) => u.email === clean.email)) {
      throw new StoreError('An account with this email already exists', 409, 'EMAIL_EXISTS');
    }
    const user = {
      id: crypto.randomUUID(),
      email: clean.email,
      passwordHash: hashPassword(clean.password),
      createdAt: new Date().toISOString(),
    };
    this.data.users.push(user);
    this.save();
    return publicUser(user);
  }

  authenticate(email, password) {
    const cleanEmail = normalizeEmail(email);
    const user = this.data.users.find((u) => u.email === cleanEmail);
    if (!user) {
      dummyVerify(password);
      return null;
    }
    if (!verifyPassword(password, user.passwordHash)) return null;
    return publicUser(user);
  }

  createSession(userId) {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    if (this.cleanup()) this.save();
    this.data.sessions.push({
      tokenHash: sha256(token),
      userId,
      createdAt: new Date(now).toISOString(),
      expiresAt: now + SESSION_TTL_MS,
    });
    this.save();
    return { token, maxAgeMs: SESSION_TTL_MS };
  }

  getUserBySessionToken(token) {
    if (!token) return null;
    const tokenHash = sha256(token);
    const session = this.data.sessions.find((s) => s.tokenHash === tokenHash);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.data.sessions = this.data.sessions.filter((s) => s.tokenHash !== tokenHash);
      this.save();
      return null;
    }
    const user = this.data.users.find((u) => u.id === session.userId);
    return user ? publicUser(user) : null;
  }

  deleteSession(token) {
    if (!token) return false;
    const tokenHash = sha256(token);
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter((s) => s.tokenHash !== tokenHash);
    if (before !== this.data.sessions.length) this.save();
    return before !== this.data.sessions.length;
  }

  createPairingCode(userId) {
    const now = Date.now();
    this.data.pairingCodes = this.data.pairingCodes.filter((c) => c.userId !== userId && c.expiresAt > now);
    let code = generatePairingCode();
    let normalized = normalizePairingCode(code);
    let attempts = 0;
    while (this.data.pairingCodes.some((c) => c.codeHash === sha256(normalized)) && attempts < 10) {
      code = generatePairingCode();
      normalized = normalizePairingCode(code);
      attempts++;
    }
    const expiresAt = now + PAIRING_TTL_MS;
    this.data.pairingCodes.push({
      codeHash: sha256(normalized),
      userId,
      createdAt: new Date(now).toISOString(),
      expiresAt,
    });
    this.save();
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  redeemPairingCode(code, meta = {}) {
    const normalized = normalizePairingCode(code);
    if (normalized.length < 6) throw new StoreError('Invalid or expired pairing code', 400, 'INVALID_PAIR_CODE');
    const now = Date.now();
    this.cleanup();
    const entry = this.data.pairingCodes.find((c) => c.codeHash === sha256(normalized));
    if (!entry) {
      this.save();
      throw new StoreError('Invalid or expired pairing code', 400, 'INVALID_PAIR_CODE');
    }
    const user = this.data.users.find((u) => u.id === entry.userId);
    if (!user) {
      this.data.pairingCodes = this.data.pairingCodes.filter((c) => c.codeHash !== entry.codeHash);
      this.save();
      throw new StoreError('Invalid or expired pairing code', 400, 'INVALID_PAIR_CODE');
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const name = String(meta.name || '').trim().slice(0, 80) || 'My Laptop';
    const device = {
      id: crypto.randomUUID(),
      userId: user.id,
      name,
      platform: String(meta.platform || '').slice(0, 60),
      version: String(meta.version || '').slice(0, 40),
      tokenHash: sha256(token),
      createdAt: new Date(now).toISOString(),
      lastSeenAt: null,
    };
    this.data.pairingCodes = this.data.pairingCodes.filter((c) => c.codeHash !== entry.codeHash);
    this.data.devices.push(device);
    this.save();
    return { device: publicDevice(device, false), token };
  }

  listDevices(userId) {
    return this.data.devices.filter((d) => d.userId === userId).map((d) => publicDevice(d, false));
  }

  getAllDevicesForUser(userId) {
    return this.data.devices.filter((d) => d.userId === userId);
  }

  getDeviceForUser(userId, deviceId) {
    const device = this.data.devices.find((d) => d.id === deviceId && d.userId === userId);
    return device ? publicDevice(device, false) : null;
  }

  findDeviceByToken(token) {
    if (!token) return null;
    const hash = sha256(token);
    const device = this.data.devices.find((d) => d.tokenHash === hash);
    return device ? publicDevice(device, false) : null;
  }

  touchDevice(deviceId) {
    const device = this.data.devices.find((d) => d.id === deviceId);
    if (!device) return;
    device.lastSeenAt = new Date().toISOString();
    this.save();
  }

  removeDevice(userId, deviceId) {
    const device = this.data.devices.find((d) => d.id === deviceId && d.userId === userId);
    if (!device) return false;
    this.data.devices = this.data.devices.filter((d) => d.id !== deviceId);
    this.save();
    return true;
  }
}

export { verifyPassword };
