'use strict';

/*
 * Moje kydy backend 1.4.0
 *
 * Express + JSON file database. Two interfaces share one state:
 *  - REST /sync for the Android phone (notes, folders, attachments,
 *    tombstones, app settings, device status and asynchronous phone
 *    commands), REST /attachments/:id for attachment file upload/download,
 *    and
 *  - MCP Streamable HTTP at /mcp exposing the full app feature set to any
 *    MCP agent (CRUD, bulk operations, reminders, export/import, backup /
 *    restore, settings and phone commands).
 *
 * Backward compatibility: old sync payloads (without settings /
 * commandResults / deviceStatus), old stored data (without settings,
 * phoneCommands, lastPhoneSyncAt, deviceStatus or reminderAt) and the old
 * list_notes / search_notes array return shape keep working.
 */

const express = require('express');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const BACKEND_VERSION = '1.4.0';
const PORT = Number(process.env.PORT || 3000);
const TOKEN = process.env.MCP_TOKEN || '';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const ATTACHMENTS_DIR = process.env.ATTACHMENTS_DIR ||
  path.join(path.dirname(DATA_FILE), 'attachments');
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const MAX_TITLE = 500;
const MAX_CONTENT = 200000;
const MAX_NAME = 200;
const MAX_ATTACHMENT_SIZE = 25 * 1024 * 1024; // 25 MB per attachment
const MAX_ATTACHMENT_NAME = 255;
const MAX_MIME_TYPE = 128;
const MAX_EXPORT_CHARS = 64000000;
const MAX_IMPORT_CHARS = 64000000;
const MAX_COMMANDS = 200;
const COMMAND_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TIMESTAMP = 4102444800000; // 2100-01-01
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SORT_ORDERS = [
  'alphabetical_asc', 'alphabetical_desc',
  'created_desc', 'created_asc',
  'updated_desc', 'updated_asc'
];
const NOTE_FILTERS = ['all', 'starred', 'reminders', 'no_folder', 'folder'];
const COMMAND_TYPES = ['sync', 'backup'];
const COMMAND_STATUSES = ['pending', 'done', 'failed', 'expired', 'cancelled'];

// Dates in TXT/HTML exports are rendered in this zone (the phone uses its
// local zone). Override with TIME_ZONE or TZ in the environment.
function resolveTimeZone() {
  for (const candidate of [process.env.TIME_ZONE, process.env.TZ, 'Europe/Bratislava']) {
    if (!candidate) continue;
    try {
      new Intl.DateTimeFormat('en-GB', { timeZone: candidate });
      return candidate;
    } catch (_) { /* try the next candidate */ }
  }
  return 'UTC';
}
const TIME_ZONE = resolveTimeZone();

if (TOKEN.length < 16) {
  console.error('MCP_TOKEN must be set to at least 16 characters.');
  process.exit(1);
}

function now() { return Date.now(); }
function uuid() { return crypto.randomUUID(); }
function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function validId(v) { return typeof v === 'string' && ID_RE.test(v); }
function validTimestamp(v) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_TIMESTAMP;
}
function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

// ------------------------------------------------------------------ settings

function defaultSettings() {
  return {
    sortOrder: 'updated_desc',
    starredFirst: true,
    autoBackupEnabled: false,
    updatedAt: 0,
    version: 0
  };
}

/** Keeps only valid stored settings values; anything else falls back. */
function normalizeStoredSettings(raw) {
  const settings = defaultSettings();
  if (!isObject(raw)) return settings;
  if (SORT_ORDERS.includes(raw.sortOrder)) settings.sortOrder = raw.sortOrder;
  if (typeof raw.starredFirst === 'boolean') settings.starredFirst = raw.starredFirst;
  if (typeof raw.autoBackupEnabled === 'boolean') settings.autoBackupEnabled = raw.autoBackupEnabled;
  if (validTimestamp(raw.updatedAt)) settings.updatedAt = raw.updatedAt;
  if (Number.isInteger(raw.version) && raw.version >= 0) settings.version = raw.version;
  return settings;
}

const SETTINGS_KEYS = ['sortOrder', 'starredFirst', 'autoBackupEnabled', 'updatedAt', 'version'];

/**
 * Validates a settings object arriving over /sync. Unknown keys and wrong
 * types/enum values are rejected so a buggy client cannot silently corrupt
 * the shared settings. Missing keys are allowed (partial update).
 */
function validateSyncSettings(raw) {
  if (!isObject(raw)) throw new Error('settings must be an object');
  for (const key of Object.keys(raw)) {
    if (!SETTINGS_KEYS.includes(key)) throw new Error(`settings.${key} is not a known setting`);
  }
  const out = {};
  if (raw.sortOrder !== undefined) {
    if (!SORT_ORDERS.includes(raw.sortOrder)) {
      throw new Error(`settings.sortOrder must be one of: ${SORT_ORDERS.join(', ')}`);
    }
    out.sortOrder = raw.sortOrder;
  }
  for (const key of ['starredFirst', 'autoBackupEnabled']) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'boolean') throw new Error(`settings.${key} must be a boolean`);
      out[key] = raw[key];
    }
  }
  if (raw.updatedAt !== undefined) {
    if (!validTimestamp(raw.updatedAt)) throw new Error('settings.updatedAt must be epoch milliseconds');
    out.updatedAt = raw.updatedAt;
  }
  if (raw.version !== undefined) {
    if (!Number.isInteger(raw.version) || raw.version < 0 || raw.version > 1000000000) {
      throw new Error('settings.version must be a non-negative integer');
    }
    out.version = raw.version;
  }
  return out;
}

/**
 * Last-writer-wins settings merge: the incoming settings win when their
 * updatedAt is newer, or equal with a higher version. Returns true when
 * the incoming settings were applied.
 */
function mergeSyncSettings(incoming) {
  const incomingUpdatedAt = incoming.updatedAt === undefined ? 0 : incoming.updatedAt;
  const incomingVersion = incoming.version === undefined ? 0 : incoming.version;
  const wins = incomingUpdatedAt > db.settings.updatedAt ||
    (incomingUpdatedAt === db.settings.updatedAt && incomingVersion > db.settings.version);
  if (!wins) return false;
  for (const key of ['sortOrder', 'starredFirst', 'autoBackupEnabled']) {
    if (incoming[key] !== undefined) db.settings[key] = incoming[key];
  }
  db.settings.updatedAt = incomingUpdatedAt;
  db.settings.version = incomingVersion;
  return true;
}

/** Applies a settings patch made through MCP, bumping updatedAt/version. */
function applySettingsPatch(patch) {
  for (const key of ['sortOrder', 'starredFirst', 'autoBackupEnabled']) {
    if (patch[key] !== undefined) db.settings[key] = patch[key];
  }
  db.settings.updatedAt = Math.max(now(), db.settings.updatedAt + 1);
  db.settings.version += 1;
  return clone(db.settings);
}

// ------------------------------------------------------- device status / JSON

const SECRET_KEY_RE = /token|password|secret/i;

/**
 * Validates and sanitizes a JSON value from the phone (deviceStatus or a
 * command result): bounded depth/size, and any key that looks like a
 * credential (contains token/password/secret) is removed recursively.
 */
function sanitizeJsonValue(value, field, depth, counter) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${field} must contain only finite numbers`);
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > 2000) throw new Error(`${field} contains a string that is too long`);
    return value;
  }
  if (depth > 6) throw new Error(`${field} is nested too deeply`);
  if (Array.isArray(value)) {
    if (value.length > 100) throw new Error(`${field} contains an array that is too large`);
    return value.map((item) => sanitizeJsonValue(item, field, depth + 1, counter));
  }
  if (isObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (key.length > 100) throw new Error(`${field} contains a key that is too long`);
      if (SECRET_KEY_RE.test(key)) continue; // never store credentials
      counter.keys += 1;
      if (counter.keys > 200) throw new Error(`${field} has too many keys`);
      out[key] = sanitizeJsonValue(item, field, depth + 1, counter);
    }
    return out;
  }
  throw new Error(`${field} must be a JSON value`);
}

function validateDeviceStatus(raw) {
  if (raw === null) return null;
  if (!isObject(raw)) throw new Error('deviceStatus must be an object or null');
  const sanitized = sanitizeJsonValue(raw, 'deviceStatus', 0, { keys: 0 });
  if (JSON.stringify(sanitized).length > 32768) throw new Error('deviceStatus is too large');
  return sanitized;
}

// ------------------------------------------------------------ phone commands

function normalizeStoredCommand(raw) {
  if (!isObject(raw) || !validId(raw.id)) return null;
  if (!COMMAND_TYPES.includes(raw.type) || !COMMAND_STATUSES.includes(raw.status)) return null;
  if (!validTimestamp(raw.createdAt) || !validTimestamp(raw.expiresAt)) return null;
  return {
    id: raw.id,
    type: raw.type,
    status: raw.status,
    createdAt: raw.createdAt,
    expiresAt: raw.expiresAt,
    completedAt: validTimestamp(raw.completedAt) ? raw.completedAt : null,
    result: raw.result === undefined ? null : raw.result,
    error: typeof raw.error === 'string' ? raw.error : null
  };
}

/**
 * Lazy command housekeeping: pending commands past expiresAt become
 * expired, finished commands older than 30 days are dropped, and at most
 * 200 commands are retained (oldest finished first). Returns true when
 * the stored state changed.
 */
function pruneCommands(at = now()) {
  let changed = false;
  for (const command of db.phoneCommands) {
    if (command.status === 'pending' && command.expiresAt <= at) {
      command.status = 'expired';
      command.completedAt = command.expiresAt;
      changed = true;
    }
  }
  const cutoff = at - COMMAND_RETENTION_MS;
  const before = db.phoneCommands.length;
  db.phoneCommands = db.phoneCommands.filter((command) => {
    if (command.status === 'pending') return true;
    const finishedAt = command.completedAt ?? command.expiresAt ?? command.createdAt;
    return finishedAt >= cutoff;
  });
  if (db.phoneCommands.length !== before) changed = true;
  while (db.phoneCommands.length > MAX_COMMANDS) {
    let index = db.phoneCommands.findIndex((c) => c.status !== 'pending');
    if (index < 0) index = 0; // all pending: drop the oldest
    db.phoneCommands.splice(index, 1);
    changed = true;
  }
  return changed;
}

function refreshCommands() {
  if (pruneCommands()) saveDb();
}

function pendingCommands() {
  pruneCommands();
  return db.phoneCommands
    .filter((c) => c.status === 'pending')
    .sort((a, b) => a.createdAt - b.createdAt)
    .map(clone);
}

// ------------------------------------------------------------------ database

function emptyDb() {
  return {
    notes: [], folders: [], deletedNotes: [], deletedFolders: [],
    attachments: [], deletedAttachments: [],
    settings: defaultSettings(), phoneCommands: [],
    lastPhoneSyncAt: null, deviceStatus: null
  };
}

function loadDb() {
  try {
    if (!fs.existsSync(DATA_FILE)) return emptyDb();
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const loaded = emptyDb();
    loaded.notes = Array.isArray(parsed.notes) ? parsed.notes : [];
    loaded.folders = Array.isArray(parsed.folders) ? parsed.folders : [];
    loaded.deletedNotes = Array.isArray(parsed.deletedNotes) ? parsed.deletedNotes : [];
    loaded.deletedFolders = Array.isArray(parsed.deletedFolders) ? parsed.deletedFolders : [];
    // Fields added in 1.4.0; older data files simply do not have them.
    // Attachment metadata is validated on load so a corrupt entry cannot
    // break the server (or point outside the attachments directory).
    loaded.attachments = Array.isArray(parsed.attachments)
      ? parsed.attachments.map(normalizeStoredAttachment).filter(Boolean)
      : [];
    loaded.deletedAttachments = Array.isArray(parsed.deletedAttachments)
      ? parsed.deletedAttachments.filter((t) =>
          isObject(t) && validId(t.id) && validTimestamp(t.deletedAt))
          .map((t) => ({ id: t.id, deletedAt: t.deletedAt }))
      : [];
    // Fields added in 1.2.0; older data files simply do not have them.
    loaded.settings = normalizeStoredSettings(parsed.settings);
    loaded.phoneCommands = Array.isArray(parsed.phoneCommands)
      ? parsed.phoneCommands.map(normalizeStoredCommand).filter(Boolean)
      : [];
    loaded.lastPhoneSyncAt = validTimestamp(parsed.lastPhoneSyncAt) ? parsed.lastPhoneSyncAt : null;
    loaded.deviceStatus = isObject(parsed.deviceStatus) ? parsed.deviceStatus : null;
    return loaded;
  } catch (error) {
    console.error('Could not load database; refusing to overwrite it:', error.message);
    process.exit(1);
  }
}

let db = loadDb();
// Backfill fields for notes stored before they existed.
for (const note of db.notes) {
  if (note.reminderAt === undefined) note.reminderAt = null;
  if (note.isStarred === undefined) note.isStarred = false;
  if (note.folderId === undefined) note.folderId = null;
  if (note.title === undefined) note.title = '';
  if (note.content === undefined) note.content = '';
}
pruneCommands();

function saveDb() {
  const dir = path.dirname(DATA_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${DATA_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const payload = JSON.stringify(db, null, 2);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, payload);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, DATA_FILE);
  try {
    const dirFd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch (_) {
    // Directory fsync is not available on every filesystem.
  }
}

const app = express();
app.disable('x-powered-by');
// Import/restore payloads can carry up to 64,000,000 characters of content,
// which is more than 8 MB on the wire for non-ASCII text, and a 25 MB
// attachment sent base64-encoded via MCP is about 33.4 MB of JSON.
// Attachment file uploads (PUT /attachments/:id) are raw bytes and must
// never go through the JSON parser, whatever their Content-Type is.
app.use(express.json({
  limit: '80mb',
  type: (req) => {
    if (req.method === 'PUT' && /^\/attachments\/[^/]+$/.test(req.path || '')) return false;
    const contentType = String(req.headers['content-type'] || '')
      .split(';')[0].trim().toLowerCase();
    return contentType === 'application/json' || contentType.endsWith('+json');
  }
}));

function timingSafeEqualString(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (aa.length !== bb.length) {
    crypto.timingSafeEqual(bb, bb);
    return false;
  }
  return crypto.timingSafeEqual(aa, bb);
}

// Rate limit for failed authentication attempts, per client IP. The backend
// may be publicly reachable (Render, or a Home Assistant add-on behind a
// reverse proxy), so token guessing must be slowed down. Successful auth
// clears the counter for that IP. Tunable via env for tests/deployments.
const AUTH_FAIL_LIMIT = Math.max(1, Number(process.env.AUTH_FAIL_LIMIT || 20));
const AUTH_FAIL_WINDOW_MS = Math.max(1000, Number(process.env.AUTH_FAIL_WINDOW_MS || 10 * 60 * 1000));
const authFailures = new Map(); // ip -> array of failure timestamps

function isPrivateAddress(ip) {
  if (!ip) return false;
  const addr = String(ip).replace(/^::ffff:/, '');
  return addr === '::1' || addr.startsWith('127.') || addr.startsWith('10.') ||
    addr.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(addr) ||
    addr.startsWith('fe80:') || addr.startsWith('fd') || addr.startsWith('fc');
}

function clientIp(req) {
  // Trust X-Forwarded-For only when the direct peer is a local/private
  // reverse proxy (e.g. Nginx Proxy Manager on the same host/LAN). A public
  // direct peer could otherwise spoof the header to evade the limit.
  const remote = req.socket && req.socket.remoteAddress;
  if (isPrivateAddress(remote)) {
    const forwarded = req.get('x-forwarded-for');
    if (forwarded) return forwarded.split(',')[0].trim();
  }
  return remote || 'unknown';
}

function pruneAuthFailures(ip, at) {
  const list = (authFailures.get(ip) || []).filter((t) => at - t < AUTH_FAIL_WINDOW_MS);
  if (list.length) authFailures.set(ip, list); else authFailures.delete(ip);
  return list;
}

function requireToken(req, res, next) {
  const ip = clientIp(req);
  const at = now();
  const failures = pruneAuthFailures(ip, at);
  if (failures.length >= AUTH_FAIL_LIMIT) {
    const retryAfterSec = Math.max(1, Math.ceil((failures[0] + AUTH_FAIL_WINDOW_MS - at) / 1000));
    res.set('Retry-After', String(retryAfterSec));
    console.error(`Auth rate limit: rejecting ${req.method} ${req.path} from ${ip} (${failures.length} failed attempts)`);
    return res.status(429).json({ error: 'too many failed authentication attempts, try again later' });
  }
  const header = req.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match || !timingSafeEqualString(match[1], TOKEN)) {
    failures.push(at);
    authFailures.set(ip, failures);
    // Log the attempt without ever logging the presented token.
    console.error(`Failed auth attempt from ${ip} on ${req.method} ${req.path} (${failures.length}/${AUTH_FAIL_LIMIT})`);
    res.set('WWW-Authenticate', 'Bearer');
    return res.status(401).json({ error: 'unauthorized' });
  }
  authFailures.delete(ip);
  return next();
}

function cleanString(v, max, field) {
  if (typeof v !== 'string') throw new Error(`${field} must be a string`);
  if (v.length > max) throw new Error(`${field} is too long (max ${max} characters)`);
  return v;
}

/** Monotonic updatedAt so a change always wins sync merges. */
function touch(entity) {
  entity.updatedAt = Math.max(now(), (entity.updatedAt || 0) + 1);
  return entity.updatedAt;
}

function tombstone(list, id) {
  return list.find((x) => x.id === id) || null;
}

function setTombstone(list, id, deletedAt) {
  const existing = tombstone(list, id);
  if (existing) existing.deletedAt = Math.max(existing.deletedAt || 0, deletedAt);
  else list.push({ id, deletedAt });
}

function removeTombstone(list, id) {
  const i = list.findIndex((x) => x.id === id);
  if (i >= 0) list.splice(i, 1);
}

function folderExists(id) {
  return id === null || db.folders.some((f) => f.id === id);
}

function folderName(id) {
  if (id === null || id === undefined) return null;
  const folder = db.folders.find((f) => f.id === id);
  return folder ? folder.name : null;
}

function normalizeFolder(input, { requireId = true } = {}) {
  if (!isObject(input)) throw new Error('folder must be an object');
  const id = input.id === undefined && !requireId ? uuid() : input.id;
  if (!validId(id)) throw new Error('folder.id is invalid');
  const name = cleanString(input.name, MAX_NAME, 'folder.name').trim();
  if (!name) throw new Error('folder.name must not be empty');
  const createdAt = input.createdAt === undefined ? now() : input.createdAt;
  const updatedAt = input.updatedAt === undefined ? createdAt : input.updatedAt;
  if (!validTimestamp(createdAt) || !validTimestamp(updatedAt)) throw new Error('folder timestamps are invalid');
  return { id, name, createdAt, updatedAt };
}

function normalizeNote(input, { requireId = true } = {}) {
  if (!isObject(input)) throw new Error('note must be an object');
  const id = input.id === undefined && !requireId ? uuid() : input.id;
  if (!validId(id)) throw new Error('note.id is invalid');
  const title = input.title === undefined ? '' : cleanString(input.title, MAX_TITLE, 'note.title');
  const content = input.content === undefined ? '' : cleanString(input.content, MAX_CONTENT, 'note.content');
  let folderId = input.folderId === undefined ? null : input.folderId;
  if (folderId !== null && !validId(folderId)) throw new Error('note.folderId is invalid');
  if (!folderExists(folderId)) folderId = null;
  const createdAt = input.createdAt === undefined ? now() : input.createdAt;
  const updatedAt = input.updatedAt === undefined ? createdAt : input.updatedAt;
  if (!validTimestamp(createdAt) || !validTimestamp(updatedAt)) throw new Error('note timestamps are invalid');
  if (input.isStarred !== undefined && typeof input.isStarred !== 'boolean') throw new Error('note.isStarred must be boolean');
  const reminderAt = input.reminderAt === undefined ? null : input.reminderAt;
  if (reminderAt !== null && !validTimestamp(reminderAt)) {
    throw new Error('note.reminderAt must be epoch milliseconds or null');
  }
  return { id, title, content, folderId, createdAt, updatedAt, isStarred: Boolean(input.isStarred), reminderAt };
}

function mergeFolder(input) {
  const folder = normalizeFolder(input);
  const deleted = tombstone(db.deletedFolders, folder.id);
  if (deleted && deleted.deletedAt >= folder.updatedAt) return null;
  if (deleted) removeTombstone(db.deletedFolders, folder.id);
  const existing = db.folders.find((f) => f.id === folder.id);
  if (!existing) db.folders.push(folder);
  else if (folder.updatedAt > existing.updatedAt) Object.assign(existing, folder);
  return db.folders.find((f) => f.id === folder.id);
}

function mergeNote(input) {
  const note = normalizeNote(input);
  const deleted = tombstone(db.deletedNotes, note.id);
  if (deleted && deleted.deletedAt >= note.updatedAt) return null;
  if (deleted) removeTombstone(db.deletedNotes, note.id);
  const existing = db.notes.find((n) => n.id === note.id);
  if (!existing) db.notes.push(note);
  else if (note.updatedAt > existing.updatedAt) Object.assign(existing, note);
  return db.notes.find((n) => n.id === note.id);
}

function deleteNoteById(id, deletedAt = now()) {
  if (!validId(id)) throw new Error('note.id is invalid');
  if (!validTimestamp(deletedAt)) throw new Error('deletedAt is invalid');
  const existing = db.notes.find((n) => n.id === id);
  if (existing && existing.updatedAt > deletedAt) return false;
  // Cascade: the note's attachments (files + metadata) go with it and
  // their tombstones propagate the deletion to the phone.
  deleteAttachmentsForNote(id, deletedAt);
  db.notes = db.notes.filter((n) => n.id !== id);
  setTombstone(db.deletedNotes, id, deletedAt);
  return true;
}

function deleteFolderById(id, deletedAt = now()) {
  if (!validId(id)) throw new Error('folder.id is invalid');
  if (!validTimestamp(deletedAt)) throw new Error('deletedAt is invalid');
  const existing = db.folders.find((f) => f.id === id);
  if (existing && existing.updatedAt > deletedAt) return false;
  db.folders = db.folders.filter((f) => f.id !== id);
  for (const note of db.notes) {
    if (note.folderId === id) {
      note.folderId = null;
      note.updatedAt = Math.max(note.updatedAt, deletedAt);
    }
  }
  setTombstone(db.deletedFolders, id, deletedAt);
  return true;
}

// ---------------------------------------------------------------- attachments
// Attachment metadata lives in db.attachments, the file bytes on disk as
// ATTACHMENTS_DIR/<id> (the id is validated against ID_RE, so it can never
// escape the directory). db.deletedAttachments holds tombstones exactly
// like deletedNotes: once an attachment id is tombstoned it never comes
// back, uploads for it are rejected with 409.

function attachmentPath(id) {
  if (!validId(id)) throw new Error('attachment.id is invalid');
  return path.join(ATTACHMENTS_DIR, id);
}

function writeAttachmentFile(id, buffer) {
  fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
  const target = attachmentPath(id);
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

function readAttachmentFile(id) {
  try {
    return fs.readFileSync(attachmentPath(id));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function removeAttachmentFile(id) {
  if (!validId(id)) return;
  try {
    fs.unlinkSync(attachmentPath(id));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function attachmentsForNote(noteId) {
  return db.attachments
    .filter((a) => a.noteId === noteId)
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function attachmentCountForNote(noteId) {
  return db.attachments.filter((a) => a.noteId === noteId).length;
}

/** Note copy for MCP results, with its attachment count attached. */
function noteWithAttachmentCount(note) {
  return { ...clone(note), attachmentCount: attachmentCountForNote(note.id) };
}

function normalizeAttachmentName(value, field = 'attachment.name') {
  const name = cleanString(value, MAX_ATTACHMENT_NAME, field).trim();
  if (!name) throw new Error(`${field} must not be empty`);
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error(`${field} contains control characters`);
  return name;
}

function normalizeMimeType(value, field = 'attachment.mimeType') {
  if (value === undefined || value === null || value === '') return 'application/octet-stream';
  const mimeType = cleanString(value, MAX_MIME_TYPE, field).trim();
  if (!mimeType) return 'application/octet-stream';
  if (/[\u0000-\u001f\u007f]/.test(mimeType)) throw new Error(`${field} contains control characters`);
  return mimeType;
}

function normalizeAttachment(input) {
  if (!isObject(input)) throw new Error('attachment must be an object');
  if (!validId(input.id)) throw new Error('attachment.id is invalid');
  if (!validId(input.noteId)) throw new Error('attachment.noteId is invalid');
  const name = normalizeAttachmentName(input.name);
  const mimeType = normalizeMimeType(input.mimeType);
  if (!Number.isInteger(input.size) || input.size < 0 || input.size > MAX_ATTACHMENT_SIZE) {
    throw new Error(`attachment.size must be an integer between 0 and ${MAX_ATTACHMENT_SIZE}`);
  }
  const createdAt = input.createdAt === undefined ? now() : input.createdAt;
  const updatedAt = input.updatedAt === undefined ? createdAt : input.updatedAt;
  if (!validTimestamp(createdAt) || !validTimestamp(updatedAt)) {
    throw new Error('attachment timestamps are invalid');
  }
  return {
    id: input.id, noteId: input.noteId, name, mimeType,
    size: input.size, createdAt, updatedAt
  };
}

function normalizeStoredAttachment(item) {
  try {
    return normalizeAttachment(item);
  } catch (_) {
    return null;
  }
}

/**
 * Merges attachment metadata from sync. A tombstone always wins; metadata
 * for a note that is tombstoned (and not present) is dropped and the
 * attachment tombstoned instead of resurrecting as an orphan. Metadata
 * without a file on disk is accepted: the file may still arrive via
 * PUT /attachments/:id. The note itself need not exist yet either (the
 * phone uploads files before it syncs).
 */
function mergeAttachment(input) {
  const attachment = normalizeAttachment(input);
  if (tombstone(db.deletedAttachments, attachment.id)) return null;
  const noteDeleted = tombstone(db.deletedNotes, attachment.noteId);
  if (noteDeleted && !db.notes.some((n) => n.id === attachment.noteId)) {
    setTombstone(db.deletedAttachments, attachment.id,
      Math.max(noteDeleted.deletedAt, attachment.updatedAt));
    return null;
  }
  const existing = db.attachments.find((a) => a.id === attachment.id);
  if (!existing) db.attachments.push(attachment);
  else if (attachment.updatedAt > existing.updatedAt) Object.assign(existing, attachment);
  return db.attachments.find((a) => a.id === attachment.id);
}

function deleteAttachmentById(id, deletedAt = now()) {
  if (!validId(id)) throw new Error('attachment.id is invalid');
  if (!validTimestamp(deletedAt)) throw new Error('deletedAt is invalid');
  const existed = db.attachments.some((a) => a.id === id);
  db.attachments = db.attachments.filter((a) => a.id !== id);
  removeAttachmentFile(id);
  setTombstone(db.deletedAttachments, id, deletedAt);
  return existed;
}

function deleteAttachmentsForNote(noteId, deletedAt) {
  const removed = db.attachments.filter((a) => a.noteId === noteId);
  for (const attachment of removed) {
    removeAttachmentFile(attachment.id);
    setTombstone(db.deletedAttachments, attachment.id, deletedAt);
  }
  if (removed.length > 0) {
    db.attachments = db.attachments.filter((a) => a.noteId !== noteId);
  }
  return removed.length;
}

/** Strict base64 decoding for MCP/backup payloads, with the size limit. */
function decodeBase64Strict(value, field = 'contentBase64') {
  if (typeof value !== 'string') throw new Error(`${field} must be a base64 string`);
  const compact = value.replace(/\s+/g, '');
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)) {
    throw new Error(`${field} is not valid base64`);
  }
  const buffer = Buffer.from(compact, 'base64');
  if (buffer.length > MAX_ATTACHMENT_SIZE) {
    throw new Error(
      `Attachment is too large: ${buffer.length} bytes (limit ${MAX_ATTACHMENT_SIZE} bytes)`);
  }
  return buffer;
}

// ------------------------------------------- sorting / searching (Android parity)

/**
 * Lowercases and strips diacritics so search matches regardless of accents:
 * "poznamka" finds "poznámka" and vice versa. Port of the Android
 * normalizeForSearch.
 */
function normalizeForSearch(text) {
  const decomposed = String(text).normalize('NFD');
  let out = '';
  for (const ch of decomposed) {
    if (/\p{Mn}/u.test(ch)) continue;
    switch (ch) {
      case 'ß': case 'ẞ': out += 'ss'; break;
      case 'æ': case 'Æ': out += 'ae'; break;
      case 'œ': case 'Œ': out += 'oe'; break;
      case 'ø': case 'Ø': out += 'o'; break;
      case 'đ': case 'Đ': out += 'd'; break;
      case 'ł': case 'Ł': out += 'l'; break;
      default: out += ch;
    }
  }
  return out.toLowerCase();
}

function searchTerms(query) {
  return normalizeForSearch(query).split(/\s+/).filter((t) => t.length > 0);
}

/** Every query word must appear in title, content or folder name. */
function noteMatchesSearch(note, query) {
  const terms = searchTerms(query);
  if (terms.length === 0) return true;
  const haystack = normalizeForSearch(
    `${note.title}\n${note.content}\n${folderName(note.folderId) || ''}`
  );
  return terms.every((term) => haystack.includes(term));
}

/*
 * Slovak alphabetical order, ported from the Android NoteListLogic:
 * caron letters (č ď ľ ň š ť ž) and digraphs (dz dž ch) are separate
 * letters sorting after their base letter; long/umlauted vowels
 * (á ä é í ó ô ú ý) are variants that only break ties.
 */
const SLOVAK_LETTER_RANKS = new Map(
  ['a', 'b', 'c', 'č', 'd', 'ď', 'dz', 'dž', 'e', 'f', 'g', 'h', 'ch',
    'i', 'j', 'k', 'l', 'ĺ', 'ľ', 'm', 'n', 'ň', 'o', 'p', 'q', 'r', 'ŕ',
    's', 'š', 't', 'ť', 'u', 'v', 'w', 'x', 'y', 'z', 'ž']
    .map((letter, index) => [letter, index + 1])
);
const SLOVAK_VOWEL_VARIANTS = new Map([
  ['á', ['a', 1]], ['ä', ['a', 2]], ['é', ['e', 1]], ['í', ['i', 1]],
  ['ó', ['o', 1]], ['ô', ['o', 2]], ['ú', ['u', 1]], ['ý', ['y', 1]]
]);

function slovakSortKey(title) {
  const lower = title.toLowerCase();
  const primary = [];
  const variants = [];
  let i = 0;
  while (i < lower.length) {
    const two = i + 1 < lower.length ? lower.substring(i, i + 2) : '';
    if (two.length === 2 && SLOVAK_LETTER_RANKS.has(two)) {
      primary.push(SLOVAK_LETTER_RANKS.get(two));
      variants.push(0);
      i += 2;
      continue;
    }
    const ch = lower[i];
    const variant = SLOVAK_VOWEL_VARIANTS.get(ch);
    if (variant) {
      primary.push(SLOVAK_LETTER_RANKS.get(variant[0]));
      variants.push(variant[1]);
    } else if (SLOVAK_LETTER_RANKS.has(ch)) {
      primary.push(SLOVAK_LETTER_RANKS.get(ch));
      variants.push(0);
    } else {
      // Digits, spaces and punctuation sort before letters, by code.
      primary.push(-1000 + ch.codePointAt(0));
      variants.push(0);
    }
    i += 1;
  }
  return { primary, variants };
}

function compareSlovakTitles(a, b) {
  const ka = slovakSortKey(a);
  const kb = slovakSortKey(b);
  const shared = Math.min(ka.primary.length, kb.primary.length);
  for (let i = 0; i < shared; i++) {
    if (ka.primary[i] !== kb.primary[i]) return ka.primary[i] - kb.primary[i];
  }
  if (ka.primary.length !== kb.primary.length) return ka.primary.length - kb.primary.length;
  for (let i = 0; i < ka.variants.length; i++) {
    if (ka.variants[i] !== kb.variants[i]) return ka.variants[i] - kb.variants[i];
  }
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  return la < lb ? -1 : la > lb ? 1 : 0;
}

function compareNoteTitles(a, b) {
  const aBlank = a.title.trim() === '';
  const bBlank = b.title.trim() === '';
  if (aBlank !== bBlank) return aBlank ? 1 : -1; // blank titles last
  if (aBlank) return 0;
  return compareSlovakTitles(a.title.trim(), b.title.trim());
}

/**
 * Comparator identical to the Android noteComparator: optional starred
 * first, then the chosen order (blank titles last in both alphabetical
 * directions), then updated desc, created desc, title, id.
 */
function noteComparator(sortOrder, starredFirst) {
  return (a, b) => {
    if (starredFirst && a.isStarred !== b.isStarred) return a.isStarred ? -1 : 1;
    let primary;
    switch (sortOrder) {
      case 'alphabetical_asc':
        primary = compareNoteTitles(a, b);
        break;
      case 'alphabetical_desc': {
        const aBlank = a.title.trim() === '';
        const bBlank = b.title.trim() === '';
        if (aBlank !== bBlank) primary = aBlank ? 1 : -1;
        else if (aBlank) primary = 0;
        else primary = compareSlovakTitles(b.title.trim(), a.title.trim());
        break;
      }
      case 'created_desc': primary = b.createdAt - a.createdAt; break;
      case 'created_asc': primary = a.createdAt - b.createdAt; break;
      case 'updated_asc': primary = a.updatedAt - b.updatedAt; break;
      case 'updated_desc':
      default: primary = b.updatedAt - a.updatedAt; break;
    }
    if (primary !== 0) return primary;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    const byTitle = compareNoteTitles(a, b);
    if (byTitle !== 0) return byTitle;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  };
}

function noteMatchesFilter(note, filter, folderId) {
  switch (filter) {
    case 'starred': return note.isStarred === true;
    case 'reminders': return note.reminderAt !== null && note.reminderAt !== undefined;
    case 'no_folder': return note.folderId === null;
    case 'folder': return note.folderId === folderId;
    case 'all':
    default: return true;
  }
}

function selectNotes({ filter = 'all', folderId, hasFolderId = false, query } = {}) {
  return db.notes.filter((note) => {
    if (!noteMatchesFilter(note, filter, folderId)) return false;
    // An explicit folderId narrows any filter except 'folder' itself
    // (where it is the filter) and 'no_folder' (rejected by validation
    // when combined with a non-null folderId).
    if (hasFolderId && filter !== 'folder' && filter !== 'no_folder' && note.folderId !== folderId) {
      return false;
    }
    if (query !== undefined && !noteMatchesSearch(note, query)) return false;
    return true;
  });
}

function noteCounts() {
  const byFolderId = {};
  for (const folder of db.folders) byFolderId[folder.id] = 0;
  let starred = 0;
  let reminders = 0;
  let noFolder = 0;
  for (const note of db.notes) {
    if (note.isStarred) starred += 1;
    if (note.reminderAt !== null && note.reminderAt !== undefined) reminders += 1;
    if (note.folderId === null) noFolder += 1;
    else if (byFolderId[note.folderId] !== undefined) byFolderId[note.folderId] += 1;
    else byFolderId[note.folderId] = 1;
  }
  return {
    all: db.notes.length,
    starred,
    reminders,
    noFolder,
    folders: db.folders.length,
    attachments: db.attachments.length,
    byFolderId
  };
}

function folderWithCount(folder) {
  return {
    ...folder,
    noteCount: db.notes.filter((n) => n.folderId === folder.id).length
  };
}

// ------------------------------------------------------------ date formatting

const datePartsFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

function dateParts(epochMs) {
  const parts = {};
  for (const part of datePartsFormat.formatToParts(new Date(epochMs))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return parts; // {year, month, day, hour, minute} in TIME_ZONE
}

const pad2 = (n) => String(n).padStart(2, '0');

/** "dd.MM.yyyy HH:mm", same as the Android export. */
function formatDateTime(epochMs) {
  const p = dateParts(epochMs);
  return `${pad2(p.day)}.${pad2(p.month)}.${p.year} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

const SLOVAK_WEEKDAYS = ['nedeľa', 'pondelok', 'utorok', 'streda', 'štvrtok', 'piatok', 'sobota'];

/** Slovak reminder format with weekday, e.g. "nedeľa 20. 12. 2026, 9:00". */
function formatReminderDateTime(epochMs) {
  const p = dateParts(epochMs);
  const weekday = SLOVAK_WEEKDAYS[new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()];
  return `${weekday} ${p.day}. ${p.month}. ${p.year}, ${p.hour}:${pad2(p.minute)}`;
}

function fileStamp(epochMs) {
  const p = dateParts(epochMs);
  return `${p.year}${pad2(p.month)}${pad2(p.day)}-${pad2(p.hour)}${pad2(p.minute)}`;
}

// -------------------------------------------------------------------- export

function displayTitle(note) {
  return note.title.trim() === '' ? 'Bez názvu' : note.title;
}

function noteMetaLine(note) {
  const parts = [
    `Priečinok: ${folderName(note.folderId) || 'Bez priečinka'}`,
    `Vytvorené: ${formatDateTime(note.createdAt)}`,
    `Upravené: ${formatDateTime(note.updatedAt)}`
  ];
  if (note.isStarred) parts.push('★');
  if (note.reminderAt !== null && note.reminderAt !== undefined) {
    parts.push(`Pripomienka: ${formatReminderDateTime(note.reminderAt)}`);
  }
  return parts.join(' | ');
}

function attachmentNamesLine(note) {
  const names = attachmentsForNote(note.id).map((a) => a.name);
  return names.length > 0 ? `Prílohy: ${names.join(', ')}` : null;
}

function exportNoteTxt(note) {
  const attachments = attachmentNamesLine(note);
  return `${displayTitle(note)}\n${noteMetaLine(note)}\n` +
    (attachments ? `${attachments}\n` : '') +
    `${'-'.repeat(60)}\n${note.content.replace(/\s+$/, '')}\n`;
}

function exportAllTxt(notes, exportedAt) {
  let out = 'Moje kydy – export poznámok\n';
  out += `Exportované: ${formatDateTime(exportedAt)}\n`;
  out += `Počet poznámok: ${notes.length}\n`;
  for (const note of notes) {
    out += `\n${'='.repeat(60)}\n${exportNoteTxt(note)}`;
  }
  return out;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const HTML_STYLE =
  'body{font-family:sans-serif;margin:2em auto;max-width:44em;padding:0 1em;line-height:1.5}' +
  'article{border-top:1px solid #999;padding:1em 0}' +
  '.meta{color:#555;font-size:.9em;margin-bottom:.5em}' +
  '.content{white-space:pre-wrap;word-wrap:break-word}';

function noteArticleHtml(note) {
  const attachments = attachmentNamesLine(note);
  return '<article>\n' +
    `<h2>${escapeHtml(displayTitle(note))}</h2>\n` +
    `<div class="meta">${escapeHtml(noteMetaLine(note))}</div>\n` +
    (attachments ? `<div class="meta">${escapeHtml(attachments)}</div>\n` : '') +
    `<div class="content">${escapeHtml(note.content)}</div>\n</article>\n`;
}

function exportAllHtml(notes, exportedAt) {
  let body = '<h1>Moje kydy – export poznámok</h1>\n';
  body += `<p class="meta">Exportované: ${escapeHtml(formatDateTime(exportedAt))}` +
    ` | Počet poznámok: ${notes.length}</p>\n`;
  for (const note of notes) body += noteArticleHtml(note);
  return '<!DOCTYPE html>\n<html lang="sk">\n<head>\n<meta charset="utf-8">\n' +
    '<title>Moje kydy – export poznámok</title>\n' +
    `<style>${HTML_STYLE}</style>\n</head>\n<body>\n${body}</body>\n</html>\n`;
}

// Backup format "mynotes-clone-backup" v2, same shape as the Android app.
// v2 adds attachments (metadata plus base64 content for files present on
// disk; metadata alone when the file is missing) and deletedAttachments
// tombstones. Settings carry only non-secret preferences; syncUrl is
// omitted and a token is never included.
function serializeBackup({
  notes, folders, deletedNotes, deletedFolders,
  attachments = [], deletedAttachments = [], exportedAt
}) {
  const root = {
    format: 'mynotes-clone-backup',
    version: 2,
    exportedAt,
    app: 'Moje kydy',
    folders: folders.map((f) => ({
      id: f.id, name: f.name, createdAt: f.createdAt, updatedAt: f.updatedAt
    })),
    notes: notes.map((n) => ({
      id: n.id, title: n.title, content: n.content, folderId: n.folderId,
      createdAt: n.createdAt, updatedAt: n.updatedAt,
      isStarred: n.isStarred, reminderAt: n.reminderAt ?? null
    })),
    deletedNotes: deletedNotes.map((t) => ({ id: t.id, deletedAt: t.deletedAt })),
    deletedFolders: deletedFolders.map((t) => ({ id: t.id, deletedAt: t.deletedAt })),
    attachments: attachments.map((a) => {
      const entry = {
        id: a.id, noteId: a.noteId, name: a.name, mimeType: a.mimeType,
        size: a.size, createdAt: a.createdAt, updatedAt: a.updatedAt
      };
      const buffer = readAttachmentFile(a.id);
      if (buffer) entry.contentBase64 = buffer.toString('base64');
      return entry;
    }),
    deletedAttachments: deletedAttachments.map((t) => ({ id: t.id, deletedAt: t.deletedAt })),
    settings: {
      autoBackupEnabled: db.settings.autoBackupEnabled,
      sortOrder: db.settings.sortOrder,
      starredFirst: db.settings.starredFirst
    }
  };
  return `${JSON.stringify(root, null, 2)}\n`;
}

function checkExportSize(content) {
  if (content.length > MAX_EXPORT_CHARS) {
    throw new Error(
      `Export is too large: ${content.length} characters (limit ${MAX_EXPORT_CHARS}). ` +
      'Select fewer notes (noteIds) or narrow the selection with filter/folderId/query.'
    );
  }
  return content;
}

// -------------------------------------------------------------------- import
// TXT/HTML parsing ported from the Android ExportImport.kt so the backend
// splits multi-note files exactly like the phone: own TXT/HTML exports,
// KreoSoft div.note exports, article/section/div.note/entry/memo elements,
// <hr> separated chunks, repeated h1-h3 headings, TXT separator lines
// (=== --- *** ___) and repeated Markdown headings. Export headers and
// metadata lines are removed; other user text is preserved.

function titleFromFileName(fileName) {
  const base = String(fileName).split('/').pop().split('\\').pop();
  const dot = base.lastIndexOf('.');
  const withoutExtension = dot > 0 ? base.substring(0, dot) : base;
  const trimmed = withoutExtension.trim();
  return (trimmed === '' ? 'Importovaná poznámka' : trimmed).substring(0, MAX_TITLE);
}

function normalizedImportLines(text) {
  return String(text)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');
}

function isSeparatorLine(line) {
  const trimmed = line.trim();
  return trimmed.length >= 3 && /^(?:[=\-*_#~]\s*){3,}$/.test(trimmed);
}

function isStrongSeparatorLine(line) {
  const trimmed = line.trim();
  return trimmed.length >= 3 && /^=+$/.test(trimmed);
}

function isExportHeaderLine(line) {
  const lower = line.trim().toLowerCase();
  return [
    'moje kydy – export', 'moje kydy - export',
    'my notes clone – export', 'my notes clone - export',
    'my notes – export', 'my notes - export',
    'export poznámok', 'exported notes',
    'exportované:', 'exportovane:', 'exported:', 'export date:',
    'počet poznámok:', 'pocet poznamok:', 'number of notes:',
    'notes count:', 'generated:'
  ].some((prefix) => lower.startsWith(prefix));
}

/**
 * Recognizes export metadata, not ordinary prose: metadata needs either
 * several labels or a label together with a recognizable date/time.
 */
function isExportMetaLine(line) {
  const trimmed = line.trim();
  if (trimmed === '') return false;
  const lower = trimmed.toLowerCase();
  const labels = [
    'priečinok:', 'priecinok:', 'priecinkok:', 'folder:',
    'vytvorené:', 'vytvorene:', 'created:',
    'upravené:', 'upravene:', 'modified:', 'updated:',
    'pripomienka:', 'reminder:',
    'dátum:', 'datum:', 'date:', 'čas:', 'time:'
  ];
  if (lower.startsWith('prílohy:') || lower.startsWith('prilohy:') ||
      lower.startsWith('attachments:')) return true;
  const labelCount = labels.filter((label) => lower.includes(label)).length;
  const hasDate = /\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b|\b\d{4}-\d{1,2}-\d{1,2}\b/.test(trimmed);
  const hasTime = /\b\d{1,2}:\d{2}(?::\d{2})?\b/.test(trimmed);
  return labelCount >= 2 ||
    (labelCount >= 1 && (hasDate || hasTime)) ||
    (hasDate && trimmed.includes('|')) ||
    (lower.startsWith('priečinok:') && lower.includes('|'));
}

function trimBlankEdges(lines) {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start += 1;
  while (end > start && lines[end - 1].trim() === '') end -= 1;
  return lines.slice(start, end);
}

function cleanImportedTitle(raw, fallback) {
  let cleaned = String(raw).trim().replace(/^#{1,6}\s*/, '').trim();
  if (cleaned.length >= 4 && cleaned.startsWith('**') && cleaned.endsWith('**')) {
    cleaned = cleaned.substring(2, cleaned.length - 2).trim();
  }
  cleaned = cleaned.replace(/\s+/g, ' ');
  return (cleaned === '' ? fallback : cleaned).substring(0, MAX_TITLE);
}

function parseTextBlock(rawLines, fallbackTitle, useFirstLineAsTitle) {
  let lines = trimBlankEdges(rawLines);
  while (lines.length > 0 && isExportHeaderLine(lines[0])) {
    lines = trimBlankEdges(lines.slice(1));
  }
  if (lines.length === 0) return null;

  if (!useFirstLineAsTitle) {
    return {
      title: cleanImportedTitle(fallbackTitle, 'Importovaná poznámka'),
      content: lines.join('\n').trim()
    };
  }

  if (lines.length > 1 && isExportMetaLine(lines[0])) {
    lines = trimBlankEdges(lines.slice(1));
    if (lines.length === 0) return null;
  }

  const first = lines[0].trim();
  if (first.length > 200) {
    return {
      title: cleanImportedTitle(fallbackTitle, 'Importovaná poznámka'),
      content: lines.join('\n').trim()
    };
  }

  let rest = trimBlankEdges(lines.slice(1));
  if (rest.length > 0 && isExportMetaLine(rest[0])) rest = trimBlankEdges(rest.slice(1));
  if (rest.length > 0 && isSeparatorLine(rest[0])) rest = trimBlankEdges(rest.slice(1));
  if (rest.length > 0 && isExportMetaLine(rest[0])) rest = trimBlankEdges(rest.slice(1));
  while (rest.length > 0 && isSeparatorLine(rest[rest.length - 1])) {
    rest = trimBlankEdges(rest.slice(0, -1));
  }
  return {
    title: cleanImportedTitle(first, fallbackTitle),
    content: rest.join('\n').trim()
  };
}

function looksLikeOwnNoteAfterSeparator(lines, separatorIndex) {
  const following = lines.slice(separatorIndex + 1).filter((l) => l.trim() !== '');
  return following.length >= 3 &&
    isExportMetaLine(following[1]) &&
    isSeparatorLine(following[2]);
}

function splitOwnTextExport(lines) {
  const blocks = [];
  let current = [];
  lines.forEach((line, index) => {
    const currentIsOnlyHeader = current.every(
      (l) => l.trim() === '' || isExportHeaderLine(l) || isExportMetaLine(l)
    );
    if (isStrongSeparatorLine(line) &&
        (currentIsOnlyHeader || looksLikeOwnNoteAfterSeparator(lines, index))) {
      if (current.some((l) => l.trim() !== '' && !isExportHeaderLine(l))) blocks.push(current);
      current = [];
    } else {
      current.push(line);
    }
  });
  if (current.some((l) => l.trim() !== '' && !isExportHeaderLine(l))) blocks.push(current);
  return blocks;
}

function isHeaderOnlyBlock(lines) {
  const meaningful = lines.filter((l) => l.trim() !== '');
  return meaningful.length === 0 || meaningful.every(
    (l) => isExportHeaderLine(l) || isExportMetaLine(l) || isSeparatorLine(l)
  );
}

function parseImportedTextNotes(fileName, text) {
  const lines = normalizedImportLines(text);
  const fallback = titleFromFileName(fileName);
  const firstMeaningful = lines.find((l) => l.trim() !== '') || '';
  const ownExport = isExportHeaderLine(firstMeaningful) &&
    lines.some((l) => isStrongSeparatorLine(l));

  if (ownExport) {
    const notes = splitOwnTextExport(lines)
      .map((block, index) => parseTextBlock(block, `${fallback} ${index + 1}`, true))
      .filter(Boolean);
    if (notes.length > 0) return notes;
  }

  const meaningful = lines.filter((l) => l.trim() !== '');
  if (meaningful.length >= 3 && isExportMetaLine(meaningful[1]) &&
      isSeparatorLine(meaningful[2])) {
    const note = parseTextBlock(lines, fallback, true);
    return note ? [note] : [];
  }

  const headingIndices = [];
  lines.forEach((line, index) => {
    if (/^#{1,2}\s+\S.*$/.test(line.trim())) headingIndices.push(index);
  });
  if (headingIndices.length >= 2) {
    const notes = [];
    const preamble = lines.slice(0, headingIndices[0]);
    if (!isHeaderOnlyBlock(preamble)) {
      const note = parseTextBlock(preamble, fallback, false);
      if (note) notes.push(note);
    }
    headingIndices.forEach((start, position) => {
      const end = position + 1 < headingIndices.length ? headingIndices[position + 1] : lines.length;
      const note = parseTextBlock(lines.slice(start, end), `${fallback} ${position + 1}`, true);
      if (note) notes.push(note);
    });
    if (notes.length >= 2) return notes;
  }

  const separatorIndices = [];
  lines.forEach((line, index) => {
    if (isSeparatorLine(line)) separatorIndices.push(index);
  });
  if (separatorIndices.length > 0) {
    const blocks = [];
    let start = 0;
    for (const separator of separatorIndices) {
      blocks.push(lines.slice(start, separator));
      start = separator + 1;
    }
    blocks.push(lines.slice(start));
    const meaningfulBlocks = blocks.filter((b) => !isHeaderOnlyBlock(b));
    if (meaningfulBlocks.length >= 2) {
      return meaningfulBlocks
        .map((block, index) => parseTextBlock(block, `${fallback} ${index + 1}`, true))
        .filter(Boolean);
    }
    if (meaningfulBlocks.length === 1) {
      const block = meaningfulBlocks[0];
      const blockMeaningful = block.filter((l) => l.trim() !== '');
      const ownSingle = blockMeaningful.length >= 3 &&
        isExportMetaLine(blockMeaningful[1]) &&
        isSeparatorLine(blockMeaningful[2]);
      const note = parseTextBlock(block, fallback, ownSingle);
      return note ? [note] : [];
    }
    return [];
  }

  const note = parseTextBlock(lines, fallback, false);
  return note ? [note] : [];
}

function cleanHtmlForImport(html) {
  return String(html)
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|iframe|object|embed|svg|head)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
}

function htmlBody(html) {
  const match = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html);
  return match ? match[1] : html;
}

function stripTags(html) {
  return String(html).replace(/<[^>]*>/g, '');
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  aacute: 'á', Aacute: 'Á', acirc: 'â', auml: 'ä', Auml: 'Ä',
  ccaron: 'č', Ccaron: 'Č', dcaron: 'ď', Dcaron: 'Ď',
  eacute: 'é', Eacute: 'É', ecaron: 'ě', Ecaron: 'Ě',
  iacute: 'í', Iacute: 'Í', lcaron: 'ľ', Lcaron: 'Ľ',
  ncaron: 'ň', Ncaron: 'Ň', oacute: 'ó', Oacute: 'Ó',
  ocirc: 'ô', Ocirc: 'Ô', ouml: 'ö', Ouml: 'Ö',
  rcaron: 'ř', Rcaron: 'Ř', scaron: 'š', Scaron: 'Š',
  tcaron: 'ť', Tcaron: 'Ť', uacute: 'ú', Uacute: 'Ú',
  uring: 'ů', Uring: 'Ů', uuml: 'ü', Uuml: 'Ü',
  yacute: 'ý', Yacute: 'Ý', zcaron: 'ž', Zcaron: 'Ž'
};

function decodeHtmlEntities(text) {
  return String(text).replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (match, entity) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = parseInt(entity.substring(2), 16);
      return code >= 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith('#')) {
      const code = parseInt(entity.substring(1), 10);
      return code >= 0 && code <= 0x10FFFF ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[entity] !== undefined ? NAMED_ENTITIES[entity] : match;
  });
}

function stripHtmlMetaElements(fragment) {
  let result = fragment;
  const metaElement = /<(div|p|span|small|time)\b[^>]*(?:class|id)\s*=\s*["'][^"']*(?:meta|metadata|date|time|folder|created|updated)[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi;
  for (let i = 0; i < 3; i++) {
    const replaced = result.replace(metaElement, '\n');
    if (replaced === result) break;
    result = replaced;
  }
  return result;
}

/**
 * Converts an HTML fragment to plain text without executing anything:
 * active content is dropped, block elements become line breaks, list
 * items become "- item" lines and entities are decoded after tags are
 * stripped, so escaped markup stays visible as text.
 */
function htmlFragmentToText(fragment) {
  let body = cleanHtmlForImport(fragment);
  body = body
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<hr\s*\/?>/gi, '\n---\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|section|article|header|footer|blockquote|pre|ul|ol|table|h[1-6])>/gi, '\n\n')
    .replace(/<\/tr>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' | ');
  body = decodeHtmlEntities(stripTags(body));
  return body
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cleanImportedContentLines(rawLines) {
  let lines = trimBlankEdges(rawLines);
  while (lines.length > 0 &&
      (isExportHeaderLine(lines[0]) || isExportMetaLine(lines[0]) || isSeparatorLine(lines[0]))) {
    lines = trimBlankEdges(lines.slice(1));
  }
  while (lines.length > 0 && isSeparatorLine(lines[lines.length - 1])) {
    lines = trimBlankEdges(lines.slice(0, -1));
  }
  return lines;
}

function parseHtmlChunk(chunk, fallbackTitle, useFirstLineAsTitle) {
  let fragment = stripHtmlMetaElements(chunk);
  const heading = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(fragment);
  let headingTitle = null;
  if (heading) {
    const text = decodeHtmlEntities(stripTags(heading[1])).trim();
    if (text !== '') {
      headingTitle = text;
      fragment = fragment.slice(0, heading.index) +
        fragment.slice(heading.index + heading[0].length);
    }
  }
  let lines = cleanImportedContentLines(htmlFragmentToText(fragment).split('\n'));
  if (headingTitle !== null) {
    return {
      title: cleanImportedTitle(headingTitle, fallbackTitle),
      content: lines.join('\n').trim()
    };
  }
  if (lines.length === 0) return null;
  if (useFirstLineAsTitle && lines[0].length <= 200) {
    const title = lines[0];
    lines = cleanImportedContentLines(lines.slice(1));
    return {
      title: cleanImportedTitle(title, fallbackTitle),
      content: lines.join('\n').trim()
    };
  }
  return {
    title: cleanImportedTitle(fallbackTitle, 'Importovaná poznámka'),
    content: lines.join('\n').trim()
  };
}

function parseHtmlArticle(article, fallbackTitle) {
  const heading = /<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(article);
  const headingTitle = heading
    ? decodeHtmlEntities(stripTags(heading[1])).trim()
    : '';
  const contentElement = /<div[^>]*(?:class|id)\s*=\s*["'][^"']*(?:note-content|content|note-body|body)[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
    .exec(article);
  if (contentElement) {
    const lines = cleanImportedContentLines(
      htmlFragmentToText(contentElement[1]).split('\n')
    );
    return {
      title: cleanImportedTitle(headingTitle, fallbackTitle),
      content: lines.join('\n').trim()
    };
  }
  return parseHtmlChunk(article, fallbackTitle, true);
}

const NOTE_ELEMENT_OPENING =
  /<(div|article|section|li)\b[^>]*(?:class|id)\s*=\s*["'][^"']*\b(?:note|entry|memo)(?:[-_\s][^"']*)?["'][^>]*>/gi;

function extractRepeatedNoteElements(body) {
  const elements = [];
  for (const match of body.matchAll(NOTE_ELEMENT_OPENING)) {
    const tag = match[1].toLowerCase();
    const tagPattern = new RegExp(`</?${tag}\\b[^>]*>`, 'gi');
    tagPattern.lastIndex = match.index + match[0].length;
    let depth = 1;
    let end = -1;
    let tagMatch;
    while ((tagMatch = tagPattern.exec(body)) !== null) {
      if (tagMatch[0].startsWith('</')) {
        depth -= 1;
        if (depth === 0) { end = tagMatch.index; break; }
      } else if (!tagMatch[0].endsWith('/>')) {
        depth += 1;
      }
    }
    if (end > match.index + match[0].length) {
      elements.push(body.substring(match.index + match[0].length, end));
    }
  }
  // If a container also matched, keep only the innermost note elements.
  return elements.filter((element) => {
    NOTE_ELEMENT_OPENING.lastIndex = 0;
    return !NOTE_ELEMENT_OPENING.test(element);
  });
}

/**
 * Inner HTML of the first element whose class/id contains one of the
 * markers, balancing nested elements of the same tag.
 */
function extractClassedElementInner(fragment, markers) {
  const opening = new RegExp(
    `<(div|p|span|strong|b|h[1-6])\\b[^>]*(?:class|id)\\s*=\\s*["'][^"']*(?:${markers})[^"']*["'][^>]*>`,
    'i'
  ).exec(fragment);
  if (!opening) return null;
  const tag = opening[1].toLowerCase();
  const tagPattern = new RegExp(`</?${tag}\\b[^>]*>`, 'gi');
  tagPattern.lastIndex = opening.index + opening[0].length;
  let depth = 1;
  let tagMatch;
  while ((tagMatch = tagPattern.exec(fragment)) !== null) {
    if (tagMatch[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) {
        return fragment.substring(opening.index + opening[0].length, tagMatch.index);
      }
    } else if (!tagMatch[0].endsWith('/>')) {
      depth += 1;
    }
  }
  return null;
}

function parseHtmlNoteElement(element, fallbackTitle) {
  // KreoSoft My Notes export shape: div.note contains two div.date
  // metadata elements, a div.title and optionally a div.content.
  // Dates are metadata and must not become part of the note text.
  const titleHtml = extractClassedElementInner(element, 'title|name|subject|heading');
  const contentHtml = extractClassedElementInner(
    element, 'note-content|content|note-body|body|text|description'
  );
  if (titleHtml !== null) {
    const title = decodeHtmlEntities(stripTags(titleHtml)).trim();
    const lines = contentHtml === null
      ? []
      : cleanImportedContentLines(
          htmlFragmentToText(stripHtmlMetaElements(contentHtml)).split('\n')
        );
    return {
      title: cleanImportedTitle(title, fallbackTitle),
      content: lines.join('\n').trim()
    };
  }
  if (contentHtml !== null) {
    const lines = cleanImportedContentLines(
      htmlFragmentToText(stripHtmlMetaElements(contentHtml)).split('\n')
    );
    return {
      title: cleanImportedTitle('', fallbackTitle),
      content: lines.join('\n').trim()
    };
  }
  return parseHtmlArticle(element, fallbackTitle);
}

function parseImportedHtmlNotes(fileName, html) {
  const fallback = titleFromFileName(fileName);
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const documentTitle = titleMatch
    ? (decodeHtmlEntities(stripTags(titleMatch[1])).trim() || null)
    : null;
  const body = htmlBody(cleanHtmlForImport(html));

  const articles = [...body.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)]
    .map((m) => m[1]);
  const ownArticle = articles.some((a) =>
    /(?:class|id)\s*=\s*["'][^"']*(?:meta|content)[^"']*["']/i.test(a));
  if (articles.length > 1 || ownArticle) {
    const notes = articles
      .map((article, index) => parseHtmlArticle(article, `${fallback} ${index + 1}`))
      .filter((n) => n && (n.title.trim() !== '' || n.content.trim() !== ''));
    if (notes.length > 0) return notes;
  }

  const noteElements = extractRepeatedNoteElements(body);
  if (noteElements.length >= 1) {
    const notes = noteElements
      .map((element, index) => parseHtmlNoteElement(element, `${fallback} ${index + 1}`))
      .filter((n) => n && (n.title.trim() !== '' || n.content.trim() !== ''));
    if (notes.length >= 2 || (noteElements.length === 1 && notes.length === 1)) return notes;
  }

  const sections = [...body.matchAll(/<section\b[^>]*>([\s\S]*?)<\/section>/gi)]
    .map((m) => m[1]);
  if (sections.length > 1 &&
      sections.filter((s) => /<h[1-3]\b/i.test(s)).length >= 2) {
    const notes = sections
      .map((section, index) => parseHtmlChunk(section, `${fallback} ${index + 1}`, true))
      .filter((n) => n && (n.title.trim() !== '' || n.content.trim() !== ''));
    if (notes.length >= 2) return notes;
  }

  const hrChunks = body.split(/<hr\s*\/?>/i)
    .filter((chunk) => htmlFragmentToText(stripHtmlMetaElements(chunk)).trim() !== '');
  if (hrChunks.length >= 2) {
    const notes = hrChunks
      .map((chunk, index) => parseHtmlChunk(chunk, `${fallback} ${index + 1}`, true))
      .filter((n) => n && (n.title.trim() !== '' || n.content.trim() !== ''));
    if (notes.length >= 2) return notes;
  }

  const headingMatches = [...body.matchAll(/<h([1-3])\b[^>]*>[\s\S]*?<\/h\1>/gi)];
  let chosenLevel = null;
  for (let level = 1; level <= 3; level++) {
    if (headingMatches.filter((m) => Number(m[1]) === level).length >= 2) {
      chosenLevel = level;
      break;
    }
  }
  if (chosenLevel !== null) {
    const starts = headingMatches
      .filter((m) => Number(m[1]) === chosenLevel)
      .map((m) => m.index);
    const notes = [];
    const preamble = body.substring(0, starts[0]);
    const preambleLines = htmlFragmentToText(stripHtmlMetaElements(preamble))
      .split('\n').filter((l) => l.trim() !== '');
    const preambleIsHeader = preambleLines.length === 0 || preambleLines.every(
      (l) => isExportHeaderLine(l) || isExportMetaLine(l) ||
        (documentTitle !== null && l.toLowerCase() === documentTitle.toLowerCase())
    );
    if (!preambleIsHeader) {
      const note = parseHtmlChunk(preamble, fallback, false);
      if (note) notes.push(note);
    }
    starts.forEach((start, index) => {
      const end = index + 1 < starts.length ? starts[index + 1] : body.length;
      const note = parseHtmlChunk(
        body.substring(start, end), `${fallback} ${index + 1}`, true
      );
      if (note) notes.push(note);
    });
    if (notes.length >= 2) return notes;
  }

  // One ordinary HTML note: document title wins, then h1, then file name.
  const h1Match = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(body);
  const h1Title = h1Match
    ? (decodeHtmlEntities(stripTags(h1Match[1])).trim() || null)
    : null;
  let singleBody = stripHtmlMetaElements(body);
  if (documentTitle === null && h1Match) {
    singleBody = singleBody.replace(/<h1[^>]*>[\s\S]*?<\/h1>/i, '');
  }
  const contentLines = cleanImportedContentLines(
    htmlFragmentToText(singleBody).split('\n')
  );
  const content = contentLines.join('\n').trim();
  if (content === '' && documentTitle === null && h1Title === null) return [];
  return [{
    title: cleanImportedTitle(documentTitle || h1Title || '', fallback),
    content
  }];
}

// ------------------------------------------------------------- backup restore
// Merge semantics ported from the Android BackupMerge: merge by ID, the
// copy with the newer updatedAt wins, existing items are never wiped
// except by a newer tombstone from the backup, and tombstones are
// honoured so a restore does not resurrect deleted items.

function parseBackupObject(root) {
  if (!isObject(root)) throw new Error('Backup must be a JSON object');
  if (root.format !== 'mynotes-clone-backup') {
    throw new Error('Not a Moje kydy backup (missing format "mynotes-clone-backup")');
  }
  if (!Number.isInteger(root.version)) throw new Error('Backup has no format version');
  if (root.version < 1 || root.version > 2) {
    throw new Error(`Unsupported backup version: ${root.version}. This backend restores versions 1 and 2.`);
  }
  if (root.exportedAt !== undefined && !validTimestamp(root.exportedAt)) {
    throw new Error('Backup exportedAt is invalid');
  }
  for (const key of ['folders', 'notes', 'deletedNotes', 'deletedFolders',
                     'attachments', 'deletedAttachments']) {
    if (root[key] !== undefined && !Array.isArray(root[key])) {
      throw new Error(`Backup ${key} must be an array`);
    }
  }
  const rawFolders = root.folders || [];
  const rawNotes = root.notes || [];
  const rawDeletedNotes = root.deletedNotes || [];
  const rawDeletedFolders = root.deletedFolders || [];
  // Attachments arrived with backup version 2; a version 1 backup simply
  // has none (the fields are still honoured if present).
  const rawAttachments = root.attachments || [];
  const rawDeletedAttachments = root.deletedAttachments || [];
  if (rawFolders.length > 1000) throw new Error(`Backup contains too many folders (${rawFolders.length})`);
  if (rawNotes.length > 10000) throw new Error(`Backup contains too many notes (${rawNotes.length})`);
  if (rawDeletedNotes.length > 10000 || rawDeletedFolders.length > 10000 ||
      rawDeletedAttachments.length > 10000) {
    throw new Error('Backup contains too many tombstones');
  }
  if (rawAttachments.length > 10000) {
    throw new Error(`Backup contains too many attachments (${rawAttachments.length})`);
  }

  let skippedInvalid = 0;

  const foldersById = new Map();
  for (const item of rawFolders) {
    const folder = parseBackupFolder(item);
    if (!folder) { skippedInvalid += 1; continue; }
    const existing = foldersById.get(folder.id);
    if (!existing || folder.updatedAt > existing.updatedAt) foldersById.set(folder.id, folder);
  }

  const notesById = new Map();
  for (const item of rawNotes) {
    const note = parseBackupNote(item);
    if (!note) { skippedInvalid += 1; continue; }
    const existing = notesById.get(note.id);
    if (!existing || note.updatedAt > existing.updatedAt) notesById.set(note.id, note);
  }

  const attachmentsById = new Map();
  for (const item of rawAttachments) {
    const attachment = parseBackupAttachment(item);
    if (!attachment) { skippedInvalid += 1; continue; }
    const existing = attachmentsById.get(attachment.id);
    if (!existing || attachment.updatedAt > existing.updatedAt ||
        (attachment.updatedAt === existing.updatedAt &&
         attachment.contentBase64 !== undefined && existing.contentBase64 === undefined)) {
      attachmentsById.set(attachment.id, attachment);
    }
  }

  return {
    exportedAt: root.exportedAt || 0,
    folders: [...foldersById.values()],
    notes: [...notesById.values()],
    deletedNotes: parseBackupTombstones(rawDeletedNotes),
    deletedFolders: parseBackupTombstones(rawDeletedFolders),
    attachments: [...attachmentsById.values()],
    deletedAttachments: parseBackupTombstones(rawDeletedAttachments),
    skippedInvalid,
    settings: parseBackupSettings(root.settings)
  };
}

function parseBackupFolder(item) {
  if (!isObject(item) || !validId(item.id)) return null;
  if (typeof item.name !== 'string' || item.name.length > MAX_NAME) return null;
  const name = item.name.trim();
  if (name === '') return null;
  if (!validTimestamp(item.createdAt) || !validTimestamp(item.updatedAt)) return null;
  return { id: item.id, name, createdAt: item.createdAt, updatedAt: item.updatedAt };
}

function parseBackupNote(item) {
  if (!isObject(item) || !validId(item.id)) return null;
  if (typeof item.title !== 'string' || item.title.length > MAX_TITLE) return null;
  if (typeof item.content !== 'string' || item.content.length > MAX_CONTENT) return null;
  if (!validTimestamp(item.createdAt) || !validTimestamp(item.updatedAt)) return null;
  return {
    id: item.id,
    title: item.title,
    content: item.content,
    folderId: validId(item.folderId) ? item.folderId : null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    isStarred: item.isStarred === true,
    reminderAt: validTimestamp(item.reminderAt) && item.reminderAt > 0 ? item.reminderAt : null
  };
}

function parseBackupAttachment(item) {
  if (!isObject(item)) return null;
  let attachment;
  try {
    attachment = normalizeAttachment(item);
  } catch (_) {
    return null;
  }
  if (item.contentBase64 === undefined || item.contentBase64 === null) return attachment;
  let buffer;
  try {
    buffer = decodeBase64Strict(item.contentBase64);
  } catch (_) {
    return null;
  }
  // The decoded bytes are the truth; keep size in step with them.
  attachment.size = buffer.length;
  attachment.contentBase64 = item.contentBase64.replace(/\s+/g, '');
  return attachment;
}

function parseBackupTombstones(raw) {
  const byId = new Map();
  for (const item of raw) {
    if (!isObject(item) || !validId(item.id) || !validTimestamp(item.deletedAt)) continue;
    const existing = byId.get(item.id);
    if (!existing || item.deletedAt > existing.deletedAt) {
      byId.set(item.id, { id: item.id, deletedAt: item.deletedAt });
    }
  }
  return [...byId.values()];
}

/**
 * Only known non-secret settings are read from a backup. syncUrl and any
 * token-like field are ignored on purpose. Invalid values are skipped
 * individually; returns null when nothing applicable is present.
 */
function parseBackupSettings(raw) {
  if (!isObject(raw)) return null;
  const settings = {};
  if (SORT_ORDERS.includes(raw.sortOrder)) settings.sortOrder = raw.sortOrder;
  if (typeof raw.starredFirst === 'boolean') settings.starredFirst = raw.starredFirst;
  if (typeof raw.autoBackupEnabled === 'boolean') settings.autoBackupEnabled = raw.autoBackupEnabled;
  return Object.keys(settings).length > 0 ? settings : null;
}

/** Applies a parsed backup to the database; returns restore counts. */
function restoreBackup(backup) {
  const at = now();
  const localNotesById = new Map(db.notes.map((n) => [n.id, n]));
  const localFoldersById = new Map(db.folders.map((f) => [f.id, f]));
  const localAttachmentsById = new Map(db.attachments.map((a) => [a.id, a]));

  // Attachment tombstones (local + backup) always win: a tombstoned
  // attachment id is never restored.
  const attachmentTombstoneAt = new Map();
  for (const t of [...db.deletedAttachments, ...backup.deletedAttachments]) {
    const existing = attachmentTombstoneAt.get(t.id);
    if (existing === undefined || t.deletedAt > existing) {
      attachmentTombstoneAt.set(t.id, t.deletedAt);
    }
  }

  // Newest tombstone per item across local state and the backup.
  const tombstones = new Map(); // "note:<id>" / "folder:<id>" -> tombstone
  const consider = (type, t) => {
    const key = `${type}:${t.id}`;
    const existing = tombstones.get(key);
    if (!existing || t.deletedAt > existing.deletedAt) {
      tombstones.set(key, { type, id: t.id, deletedAt: t.deletedAt });
    }
  };
  for (const t of db.deletedNotes) consider('note', t);
  for (const t of db.deletedFolders) consider('folder', t);
  for (const t of backup.deletedNotes) consider('note', t);
  for (const t of backup.deletedFolders) consider('folder', t);

  const localTombstone = (type, id) => {
    const list = type === 'note' ? db.deletedNotes : db.deletedFolders;
    return tombstone(list, id);
  };
  const upsertTombstones = [];
  for (const [type, list] of [['note', backup.deletedNotes], ['folder', backup.deletedFolders]]) {
    for (const incoming of list) {
      const local = localTombstone(type, incoming.id);
      if (!local || incoming.deletedAt > local.deletedAt) {
        upsertTombstones.push({ type, id: incoming.id, deletedAt: incoming.deletedAt });
      }
    }
  }
  const deleteTombstones = [];
  let skipped = backup.skippedInvalid;

  const deleteFolderIds = [];
  for (const t of backup.deletedFolders) {
    const local = localFoldersById.get(t.id);
    if (local && t.deletedAt >= local.updatedAt) deleteFolderIds.push(t.id);
  }

  const upsertFolders = [];
  let foldersAdded = 0;
  let foldersUpdated = 0;
  for (const folder of backup.folders) {
    const tomb = tombstones.get(`folder:${folder.id}`);
    if (tomb && tomb.deletedAt >= folder.updatedAt) { skipped += 1; continue; }
    const local = localFoldersById.get(folder.id);
    if (local && local.updatedAt >= folder.updatedAt) { skipped += 1; continue; }
    upsertFolders.push(folder);
    if (tomb) deleteTombstones.push(tomb);
    if (local) foldersUpdated += 1; else foldersAdded += 1;
  }

  const resultingFolderIds = new Set(
    [...localFoldersById.keys()].filter((id) => !deleteFolderIds.includes(id))
  );
  for (const folder of upsertFolders) resultingFolderIds.add(folder.id);

  const deleteNoteIds = [];
  for (const t of backup.deletedNotes) {
    const local = localNotesById.get(t.id);
    if (local && t.deletedAt >= local.updatedAt) deleteNoteIds.push(t.id);
  }

  const upsertNotes = [];
  const upsertedNoteIds = new Set();
  let notesAdded = 0;
  let notesUpdated = 0;
  for (const note of backup.notes) {
    const tomb = tombstones.get(`note:${note.id}`);
    if (tomb && tomb.deletedAt >= note.updatedAt) { skipped += 1; continue; }
    const local = localNotesById.get(note.id);
    if (local && local.updatedAt >= note.updatedAt) { skipped += 1; continue; }
    const normalized = note.folderId !== null && !resultingFolderIds.has(note.folderId)
      ? { ...note, folderId: null }
      : note;
    upsertNotes.push(normalized);
    upsertedNoteIds.add(note.id);
    if (tomb) deleteTombstones.push(tomb);
    if (local) notesUpdated += 1; else notesAdded += 1;
  }

  // Local notes whose folder was deleted by a backup tombstone move to
  // "no folder" instead of disappearing with the folder.
  if (deleteFolderIds.length > 0) {
    for (const note of db.notes) {
      if (deleteFolderIds.includes(note.folderId) &&
          !deleteNoteIds.includes(note.id) &&
          !upsertedNoteIds.has(note.id)) {
        upsertNotes.push({ ...note, folderId: null, updatedAt: Math.max(note.updatedAt, at) });
        notesUpdated += 1;
      }
    }
  }

  // Attachment plan. An attachment is restored only when its note will
  // exist after the restore: a note deleted after the backup was made is
  // not resurrected, and neither are its attachments.
  const resultingNoteIds = new Set(
    [...localNotesById.keys()].filter((id) => !deleteNoteIds.includes(id))
  );
  for (const note of upsertNotes) resultingNoteIds.add(note.id);

  const deleteAttachmentIds = new Set();
  const attachmentTombstoneUpserts = [];
  for (const t of backup.deletedAttachments) {
    if (localAttachmentsById.has(t.id)) deleteAttachmentIds.add(t.id);
    const local = tombstone(db.deletedAttachments, t.id);
    if (!local || t.deletedAt > local.deletedAt) {
      attachmentTombstoneUpserts.push({ id: t.id, deletedAt: t.deletedAt });
    }
  }
  // Cascade: attachments of notes deleted by a backup tombstone go too.
  for (const attachment of db.attachments) {
    if (!deleteNoteIds.includes(attachment.noteId)) continue;
    deleteAttachmentIds.add(attachment.id);
    const noteTombstone = backup.deletedNotes.find((t) => t.id === attachment.noteId);
    attachmentTombstoneUpserts.push({
      id: attachment.id,
      deletedAt: noteTombstone ? noteTombstone.deletedAt : at
    });
  }

  const upsertAttachments = [];
  const healAttachmentFiles = [];
  let attachmentsAdded = 0;
  let attachmentsUpdated = 0;
  for (const item of backup.attachments) {
    const { contentBase64, ...metadata } = item;
    if (attachmentTombstoneAt.has(metadata.id)) { skipped += 1; continue; }
    if (!resultingNoteIds.has(metadata.noteId)) { skipped += 1; continue; }
    const buffer = contentBase64 === undefined
      ? null
      : decodeBase64Strict(contentBase64);
    const local = localAttachmentsById.get(metadata.id);
    if (local && local.updatedAt >= metadata.updatedAt) {
      // Local metadata wins, but a file missing on disk is healed from
      // the backup content when available.
      if (buffer && !readAttachmentFile(metadata.id)) {
        healAttachmentFiles.push({ id: metadata.id, buffer });
      } else {
        skipped += 1;
      }
      continue;
    }
    upsertAttachments.push({ metadata, buffer });
    if (local) attachmentsUpdated += 1; else attachmentsAdded += 1;
  }

  // Apply the plan.
  for (const t of upsertTombstones) {
    setTombstone(t.type === 'note' ? db.deletedNotes : db.deletedFolders, t.id, t.deletedAt);
  }
  for (const folder of upsertFolders) {
    const existing = db.folders.find((f) => f.id === folder.id);
    if (existing) Object.assign(existing, folder);
    else db.folders.push({ ...folder });
  }
  for (const note of upsertNotes) {
    const existing = db.notes.find((n) => n.id === note.id);
    if (existing) Object.assign(existing, note);
    else db.notes.push({ ...note });
  }
  if (deleteNoteIds.length > 0) {
    db.notes = db.notes.filter((n) => !deleteNoteIds.includes(n.id));
  }
  if (deleteFolderIds.length > 0) {
    db.folders = db.folders.filter((f) => !deleteFolderIds.includes(f.id));
  }
  let attachmentsDeleted = 0;
  for (const id of deleteAttachmentIds) {
    if (db.attachments.some((a) => a.id === id)) attachmentsDeleted += 1;
  }
  if (deleteAttachmentIds.size > 0) {
    db.attachments = db.attachments.filter((a) => !deleteAttachmentIds.has(a.id));
    for (const id of deleteAttachmentIds) removeAttachmentFile(id);
  }
  for (const t of attachmentTombstoneUpserts) {
    setTombstone(db.deletedAttachments, t.id, t.deletedAt);
  }
  for (const { metadata, buffer } of upsertAttachments) {
    const existing = db.attachments.find((a) => a.id === metadata.id);
    if (existing) Object.assign(existing, metadata);
    else db.attachments.push({ ...metadata });
    if (buffer) writeAttachmentFile(metadata.id, buffer);
  }
  for (const { id, buffer } of healAttachmentFiles) writeAttachmentFile(id, buffer);
  for (const t of deleteTombstones) {
    removeTombstone(t.type === 'note' ? db.deletedNotes : db.deletedFolders, t.id);
  }

  let settingsApplied = false;
  if (backup.settings) {
    applySettingsPatch(backup.settings);
    settingsApplied = true;
  }

  return {
    added: notesAdded + foldersAdded + attachmentsAdded,
    updated: notesUpdated + foldersUpdated + attachmentsUpdated,
    skipped,
    deleted: deleteNoteIds.length + deleteFolderIds.length + attachmentsDeleted,
    notesAdded,
    notesUpdated,
    foldersAdded,
    foldersUpdated,
    notesDeleted: deleteNoteIds.length,
    foldersDeleted: deleteFolderIds.length,
    attachmentsAdded,
    attachmentsUpdated,
    attachmentsDeleted,
    settingsApplied,
    settings: clone(db.settings)
  };
}

// ------------------------------------------------------------------ sync API

function publicState(acknowledgedCommandIds = []) {
  return {
    notes: [...db.notes].sort((a, b) => b.updatedAt - a.updatedAt),
    folders: [...db.folders].sort((a, b) => a.name.localeCompare(b.name)),
    deletedNotes: [...db.deletedNotes],
    deletedFolders: [...db.deletedFolders],
    attachments: [...db.attachments]
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(clone),
    deletedAttachments: [...db.deletedAttachments],
    settings: clone(db.settings),
    pendingCommands: pendingCommands(),
    acknowledgedCommandIds,
    serverTime: now()
  };
}

app.get('/health', (_req, res) => res.json({ ok: true }));

app.get('/sync/notes', requireToken, (_req, res) => {
  refreshCommands();
  return res.json(publicState());
});
app.get('/sync', requireToken, (_req, res) => {
  refreshCommands();
  return res.json(publicState());
});

function validateCommandResults(raw) {
  if (!Array.isArray(raw)) throw new Error('commandResults must be an array');
  if (raw.length > MAX_COMMANDS) throw new Error('commandResults is too large');
  return raw.map((item) => {
    if (!isObject(item)) throw new Error('commandResults entries must be objects');
    for (const key of Object.keys(item)) {
      if (!['id', 'status', 'result', 'error', 'completedAt'].includes(key)) {
        throw new Error(`commandResults.${key} is not a known field`);
      }
    }
    if (!validId(item.id)) throw new Error('commandResults.id is invalid');
    if (item.status !== 'done' && item.status !== 'failed') {
      throw new Error("commandResults.status must be 'done' or 'failed'");
    }
    if (item.completedAt !== undefined && !validTimestamp(item.completedAt)) {
      throw new Error('commandResults.completedAt must be epoch milliseconds');
    }
    if (item.error !== undefined && item.error !== null &&
        (typeof item.error !== 'string' || item.error.length > 2000)) {
      throw new Error('commandResults.error must be a string of at most 2000 characters or null');
    }
    let result = null;
    if (item.result !== undefined && item.result !== null) {
      result = sanitizeJsonValue(item.result, 'commandResults.result', 0, { keys: 0 });
      if (JSON.stringify(result).length > 16384) {
        throw new Error('commandResults.result is too large');
      }
    }
    return {
      id: item.id,
      status: item.status,
      result,
      error: item.error === undefined ? null : item.error,
      completedAt: item.completedAt === undefined ? now() : item.completedAt
    };
  });
}

app.post('/sync', requireToken, (req, res) => {
  try {
    if (!isObject(req.body)) throw new Error('body must be an object');
    const folders = req.body.folders === undefined ? [] : req.body.folders;
    const notes = req.body.notes === undefined ? [] : req.body.notes;
    const deletedFolders = req.body.deletedFolders === undefined ? [] : req.body.deletedFolders;
    const deletedNotes = req.body.deletedNotes === undefined ? [] : req.body.deletedNotes;
    // Optional 1.4.0 fields; old payloads without them keep working.
    const attachments = req.body.attachments === undefined ? [] : req.body.attachments;
    const deletedAttachments = req.body.deletedAttachments === undefined
      ? [] : req.body.deletedAttachments;
    if (![folders, notes, deletedFolders, deletedNotes, attachments, deletedAttachments]
        .every(Array.isArray)) {
      throw new Error('notes, folders, deletedNotes, deletedFolders, attachments and deletedAttachments must be arrays');
    }
    if (folders.length > 1000 || notes.length > 10000 || deletedFolders.length > 10000 ||
        deletedNotes.length > 10000 || attachments.length > 10000 ||
        deletedAttachments.length > 10000) {
      throw new Error('sync payload is too large');
    }
    // Optional 1.2.0 fields; old payloads without them keep working.
    const incomingSettings = req.body.settings === undefined
      ? null
      : validateSyncSettings(req.body.settings);
    const commandResults = req.body.commandResults === undefined
      ? []
      : validateCommandResults(req.body.commandResults);
    const hasDeviceStatus = req.body.deviceStatus !== undefined;
    const deviceStatus = hasDeviceStatus ? validateDeviceStatus(req.body.deviceStatus) : null;

    // Validate everything before mutating, so a bad payload is not half-applied.
    const normalizedFolders = folders.map((f) => normalizeFolder(f));
    const normalizedNotes = notes.map((n) => {
      const copy = { ...n };
      const folderId = copy.folderId;
      copy.folderId = null;
      const normalized = normalizeNote(copy);
      normalized.folderId = folderId === undefined ? null : folderId;
      if (normalized.folderId !== null && !validId(normalized.folderId)) throw new Error('note.folderId is invalid');
      return normalized;
    });
    for (const t of [...deletedFolders, ...deletedNotes, ...deletedAttachments]) {
      if (!isObject(t) || !validId(t.id) || !validTimestamp(t.deletedAt)) throw new Error('invalid tombstone');
    }
    const normalizedAttachments = attachments.map((a) => normalizeAttachment(a));

    pruneCommands();
    for (const folder of normalizedFolders) mergeFolder(folder);
    for (const note of normalizedNotes) {
      if (!folderExists(note.folderId)) note.folderId = null;
      mergeNote(note);
    }
    for (const t of deletedFolders) deleteFolderById(t.id, t.deletedAt);
    for (const t of deletedNotes) deleteNoteById(t.id, t.deletedAt);
    // Attachment metadata merges after notes/tombstones so a note deleted
    // in the same payload cannot leave orphan attachments behind; an
    // attachment tombstone in the same payload then wins over metadata.
    for (const attachment of normalizedAttachments) mergeAttachment(attachment);
    for (const t of deletedAttachments) deleteAttachmentById(t.id, t.deletedAt);
    if (incomingSettings) mergeSyncSettings(incomingSettings);

    // Apply results only to still-pending commands, but acknowledge every
    // known command ID (including already finished ones) so the phone can
    // stop resending them. Unknown IDs are not acknowledged.
    const acknowledgedCommandIds = [];
    for (const result of commandResults) {
      const command = db.phoneCommands.find((c) => c.id === result.id);
      if (!command) continue;
      if (!acknowledgedCommandIds.includes(command.id)) acknowledgedCommandIds.push(command.id);
      if (command.status !== 'pending') continue;
      command.status = result.status;
      command.completedAt = result.completedAt;
      command.result = result.result;
      command.error = result.error;
    }
    if (hasDeviceStatus) db.deviceStatus = deviceStatus;
    db.lastPhoneSyncAt = now();
    pruneCommands();
    saveDb();
    return res.json(publicState(acknowledgedCommandIds));
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.post('/sync/note', requireToken, (req, res) => {
  try {
    const note = mergeNote(req.body);
    saveDb();
    return res.json({ ok: true, note });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.post('/sync/folder', requireToken, (req, res) => {
  try {
    const folder = mergeFolder(req.body);
    saveDb();
    return res.json({ ok: true, folder });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.delete('/sync/note/:id', requireToken, (req, res) => {
  try {
    const deletedAt = req.body && req.body.deletedAt !== undefined ? req.body.deletedAt : now();
    const deleted = deleteNoteById(req.params.id, deletedAt);
    saveDb();
    return res.json({ ok: true, deleted });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.delete('/sync/folder/:id', requireToken, (req, res) => {
  try {
    const deletedAt = req.body && req.body.deletedAt !== undefined ? req.body.deletedAt : now();
    const deleted = deleteFolderById(req.params.id, deletedAt);
    saveDb();
    return res.json({ ok: true, deleted });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

// ------------------------------------------------------- attachment file API
// The phone uploads the file bytes here (before syncing metadata), and
// downloads files it is missing. Metadata also travels in /sync; an upload
// alone is enough to create the metadata. The note need not exist on the
// server yet at upload time.

const rawAttachmentBody = express.raw({ limit: MAX_ATTACHMENT_SIZE, type: () => true });

app.put('/attachments/:id', requireToken, rawAttachmentBody, (req, res) => {
  try {
    const id = req.params.id;
    if (!validId(id)) return res.status(400).json({ error: 'attachment.id is invalid' });
    const noteId = req.get('x-note-id');
    if (!noteId) return res.status(400).json({ error: 'X-Note-Id header is required' });
    if (!validId(noteId)) return res.status(400).json({ error: 'X-Note-Id is invalid' });
    const encodedName = req.get('x-file-name');
    if (!encodedName) return res.status(400).json({ error: 'X-File-Name header is required' });
    let name;
    try {
      name = normalizeAttachmentName(decodeURIComponent(encodedName), 'X-File-Name');
    } catch (error) {
      return res.status(400).json({ error: `X-File-Name is invalid: ${error.message}` });
    }
    let mimeType;
    try {
      mimeType = normalizeMimeType(req.get('content-type'), 'Content-Type');
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    let createdAt;
    const createdAtHeader = req.get('x-created-at');
    if (createdAtHeader !== undefined) {
      createdAt = Number(createdAtHeader);
      if (!validTimestamp(createdAt)) {
        return res.status(400).json({ error: 'X-Created-At must be epoch milliseconds' });
      }
    }
    if (tombstone(db.deletedAttachments, id)) {
      return res.status(409).json({ error: `Attachment was deleted: ${id}` });
    }
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (buffer.length > MAX_ATTACHMENT_SIZE) {
      return res.status(413).json({ error: 'payload too large' });
    }
    const existing = db.attachments.find((a) => a.id === id);
    const at = now();
    const metadata = {
      id,
      noteId,
      name,
      mimeType,
      size: buffer.length,
      // A re-upload without the header keeps the original creation time.
      createdAt: createdAt !== undefined ? createdAt : (existing ? existing.createdAt : at),
      updatedAt: existing ? Math.max(at, existing.updatedAt + 1) : at
    };
    writeAttachmentFile(id, buffer);
    if (existing) Object.assign(existing, metadata);
    else db.attachments.push(metadata);
    saveDb();
    return res.json(clone(metadata));
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

app.get('/attachments/:id', requireToken, (req, res) => {
  const id = req.params.id;
  if (!validId(id)) return res.status(400).json({ error: 'attachment.id is invalid' });
  const metadata = db.attachments.find((a) => a.id === id);
  if (!metadata) return res.status(404).json({ error: `Attachment not found: ${id}` });
  let stat;
  try {
    stat = fs.statSync(attachmentPath(id));
  } catch (error) {
    if (error.code === 'ENOENT') {
      return res.status(404).json({ error: `Attachment file not found: ${id}` });
    }
    throw error;
  }
  const fallbackName = metadata.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.set('Content-Type', metadata.mimeType);
  res.set('Content-Length', String(stat.size));
  res.set('Content-Disposition',
    `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodeURIComponent(metadata.name)}`);
  const stream = fs.createReadStream(attachmentPath(id));
  stream.on('error', (error) => {
    console.error(`Could not stream attachment ${id}:`, error.message);
    if (!res.headersSent) res.status(500).json({ error: 'internal error' });
    else res.destroy(error);
  });
  return stream.pipe(res);
});

app.delete('/attachments/:id', requireToken, (req, res) => {
  try {
    // Idempotent: the tombstone is recorded even for an unknown id, so a
    // late upload/sync of the same id cannot resurrect it.
    const deleted = deleteAttachmentById(req.params.id);
    saveDb();
    return res.json({ ok: true, deleted, id: req.params.id });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

// ------------------------------------------------------------------ MCP tools

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const IDEMPOTENT_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const SCHEMA = {
  id: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' },
  title: { type: 'string', maxLength: MAX_TITLE },
  content: { type: 'string', maxLength: MAX_CONTENT },
  folderName: { type: 'string', minLength: 1, maxLength: MAX_NAME },
  folderId: { type: ['string', 'null'], maxLength: 128, description: 'Folder ID, or null for no folder' },
  isStarred: { type: 'boolean' },
  reminderAt: {
    type: ['integer', 'null'], minimum: 0, maximum: MAX_TIMESTAMP,
    description: 'One-shot reminder time as epoch milliseconds, or null'
  },
  filter: {
    type: 'string', enum: NOTE_FILTERS,
    description: "all, starred, reminders, no_folder, or folder (folder requires folderId)"
  },
  sortOrder: { type: 'string', enum: SORT_ORDERS },
  starredFirst: { type: 'boolean', description: 'Keep starred notes on top regardless of sortOrder' },
  limit: { type: 'integer', minimum: 1, maximum: 1000, default: 100 },
  offset: { type: 'integer', minimum: 0, maximum: 1000000, default: 0 },
  query: { type: 'string', maxLength: 500 },
  ids: (max) => ({
    type: 'array', minItems: 1, maxItems: max,
    items: { type: 'string', minLength: 1, maxLength: 128 }
  })
};

function toolDef(name, description, properties, required, annotations) {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties,
      ...(required && required.length > 0 ? { required } : {})
    },
    annotations
  };
}

const NOTE_INPUT_PROPERTIES = {
  title: SCHEMA.title,
  content: SCHEMA.content,
  folderId: SCHEMA.folderId,
  isStarred: SCHEMA.isStarred,
  reminderAt: SCHEMA.reminderAt
};

const LIST_PROPERTIES = {
  filter: SCHEMA.filter,
  folderId: SCHEMA.folderId,
  sortOrder: SCHEMA.sortOrder,
  starredFirst: SCHEMA.starredFirst,
  limit: SCHEMA.limit,
  offset: SCHEMA.offset
};

const PHONE_COMMAND_NOTE =
  'The phone executes this at its next synchronization (about every 30 seconds ' +
  'while the app is open, about every 15 minutes in the background), not immediately. ' +
  'Poll get_phone_command or get_status for the result.';

const MCP_TOOLS = [
  // --- original nine tools (kept first, same names) ---
  toolDef('create_note',
    'Create a new note with a title and content, optionally in a folder, starred, and/or with a one-shot reminder (reminderAt, epoch milliseconds). Returns the created note.',
    NOTE_INPUT_PROPERTIES, ['title', 'content'], WRITE),
  toolDef('update_note',
    'Update an existing note by id. At least one of title, content, folderId (null moves it out of its folder), isStarred or reminderAt (null clears the reminder) must be given. Returns the updated note.',
    { id: SCHEMA.id, ...NOTE_INPUT_PROPERTIES }, ['id'], WRITE),
  toolDef('delete_note',
    'DESTRUCTIVE: permanently delete a note by id (a tombstone propagates the deletion to the phone). Returns {deleted, id}.',
    { id: SCHEMA.id }, ['id'], DESTRUCTIVE),
  toolDef('get_note',
    'Get one note by id, including folderId, isStarred, reminderAt and timestamps.',
    { id: SCHEMA.id }, ['id'], READ_ONLY),
  toolDef('search_notes',
    'Search notes: every word of query must appear in the title, content or folder name, ignoring case and diacritics. With only query, returns a plain array of notes (legacy shape). With filter/folderId/sortOrder/starredFirst/limit/offset, returns {items, total, limit, offset, hasMore}; default sortOrder/starredFirst come from the app settings and limit defaults to 100.',
    { query: SCHEMA.query, ...LIST_PROPERTIES }, ['query'], READ_ONLY),
  toolDef('list_notes',
    'List notes. With no arguments or only folderId, returns a plain array sorted by last update (legacy shape). With filter/folderId/sortOrder/starredFirst/limit/offset, returns {items, total, limit, offset, hasMore}; default sortOrder/starredFirst come from the app settings and limit defaults to 100. Alphabetical order follows the Slovak alphabet.',
    LIST_PROPERTIES, [], READ_ONLY),
  toolDef('list_folders',
    'List all folders sorted by name; each folder includes noteCount.',
    {}, [], READ_ONLY),
  toolDef('create_folder',
    'Create a folder with the given name. Returns the created folder.',
    { name: SCHEMA.folderName }, ['name'], WRITE),
  toolDef('delete_folder',
    'DESTRUCTIVE: delete a folder by id; its notes are kept and move to no folder. Returns {deleted, id}.',
    { id: SCHEMA.id }, ['id'], DESTRUCTIVE),

  // --- folders ---
  toolDef('update_folder',
    'Rename an existing folder by id. Returns the updated folder including noteCount.',
    { id: SCHEMA.id, name: SCHEMA.folderName }, ['id', 'name'], WRITE),
  toolDef('get_folder',
    'Get one folder by id, including noteCount.',
    { id: SCHEMA.id }, ['id'], READ_ONLY),

  // --- bulk + duplicate ---
  toolDef('bulk_create_notes',
    'Create up to 100 notes at once. Every note is validated before anything is created, so a bad entry creates nothing. Returns {created, count}.',
    {
      notes: {
        type: 'array', minItems: 1, maxItems: 100,
        items: {
          type: 'object', additionalProperties: false,
          properties: NOTE_INPUT_PROPERTIES, required: ['title', 'content']
        }
      }
    }, ['notes'], WRITE),
  toolDef('bulk_update_notes',
    'Apply one patch (folderId and/or isStarred and/or reminderAt; null clears folder/reminder) to up to 500 notes. Returns per-item {results: [{id, ok, note|error}], updatedCount, failedCount}.',
    {
      ids: SCHEMA.ids(500),
      patch: {
        type: 'object', additionalProperties: false, minProperties: 1,
        properties: {
          folderId: SCHEMA.folderId,
          isStarred: SCHEMA.isStarred,
          reminderAt: SCHEMA.reminderAt
        }
      }
    }, ['ids', 'patch'], WRITE),
  toolDef('bulk_delete_notes',
    'DESTRUCTIVE: permanently delete up to 500 notes by id (tombstones propagate to the phone). Returns per-item {results: [{id, ok, error?}], deletedCount, failedCount}; unknown IDs fail per item and create no tombstone.',
    { ids: SCHEMA.ids(500) }, ['ids'], DESTRUCTIVE),
  toolDef('duplicate_note',
    'Duplicate a note: new id, title with the suffix " (kópia)", same content, folder, starred flag and attachments (copied with new ids). The reminder is copied only when includeReminder is true. Returns the new note including attachmentCount.',
    {
      id: SCHEMA.id,
      includeReminder: { type: 'boolean', default: false }
    }, ['id'], WRITE),

  // --- attachments ---
  toolDef('list_attachments',
    'List attachment metadata {id, noteId, name, mimeType, size, createdAt, updatedAt}, optionally only for one note (noteId), as {attachments, total}. File content is not included; use get_attachment for that.',
    { noteId: SCHEMA.id }, [], READ_ONLY),
  toolDef('add_attachment',
    'Attach a file to an existing note: name, optional mimeType (default application/octet-stream) and contentBase64 (base64-encoded bytes, at most 25 MB decoded). Returns the attachment metadata.',
    {
      noteId: SCHEMA.id,
      name: { type: 'string', minLength: 1, maxLength: MAX_ATTACHMENT_NAME },
      mimeType: { type: 'string', maxLength: MAX_MIME_TYPE },
      contentBase64: {
        type: 'string',
        maxLength: Math.ceil(MAX_ATTACHMENT_SIZE / 3) * 4,
        description: 'Base64-encoded file content (empty string for a zero-byte file)'
      }
    }, ['noteId', 'name', 'contentBase64'], WRITE),
  toolDef('get_attachment',
    'Get one attachment by id: its metadata plus contentBase64 with the base64-encoded file content.',
    { id: SCHEMA.id }, ['id'], READ_ONLY),
  toolDef('delete_attachment',
    'DESTRUCTIVE: permanently delete an attachment by id, including its file (a tombstone propagates the deletion to the phone). Returns {deleted, id}.',
    { id: SCHEMA.id }, ['id'], DESTRUCTIVE),

  // --- counts / status ---
  toolDef('get_counts',
    'Note, folder and attachment counts: {all, starred, reminders, noFolder, folders, attachments, byFolderId} where byFolderId maps every folder id to its note count.',
    {}, [], READ_ONLY),
  toolDef('get_status',
    'Backend and phone status: counts, app settings, lastPhoneSyncAt (epoch ms or null), deviceStatus reported by the phone (or null), pendingCommandCount and pendingCommands, serverTime and backendVersion.',
    {}, [], READ_ONLY),

  // --- reminders ---
  toolDef('set_reminder',
    'Set (or move) the one-shot reminder of a note to reminderAt (epoch milliseconds). Returns {note, previousReminderAt, reminderAt}.',
    {
      id: SCHEMA.id,
      reminderAt: { type: 'integer', minimum: 0, maximum: MAX_TIMESTAMP }
    }, ['id', 'reminderAt'], WRITE),
  toolDef('clear_reminder',
    'Clear the reminder of a note (no-op when it has none). Returns {note, previousReminderAt, reminderAt}.',
    { id: SCHEMA.id }, ['id'], IDEMPOTENT_WRITE),
  toolDef('complete_reminder',
    'Mark the reminder of a note as done by clearing it; fails when the note has no reminder. Returns {note, previousReminderAt, reminderAt}.',
    { id: SCHEMA.id }, ['id'], WRITE),
  toolDef('snooze_reminder',
    'Snooze a reminder: give exactly one of minutes (1..10080, counted from now) or reminderAt (epoch milliseconds). Returns {note, previousReminderAt, reminderAt}.',
    {
      id: SCHEMA.id,
      minutes: { type: 'integer', minimum: 1, maximum: 10080 },
      reminderAt: { type: 'integer', minimum: 0, maximum: MAX_TIMESTAMP }
    }, ['id'], WRITE),
  toolDef('list_reminders',
    'List notes that have a reminder, sorted by reminderAt ascending, as {items, total, limit, offset, hasMore}. includePast defaults to true; limit defaults to 100.',
    {
      includePast: { type: 'boolean', default: true },
      limit: SCHEMA.limit,
      offset: SCHEMA.offset
    }, [], READ_ONLY),

  // --- export / import / backup ---
  toolDef('export_notes',
    'Export notes as txt, html or json (backup format). Select with noteIds, or with filter/folderId/query (not both); sortOrder/starredFirst default to the app settings. Returns {format, filename, mimeType, noteCount, byteLength, exportedAt, content}; content is limited to 64000000 characters.',
    {
      format: { type: 'string', enum: ['txt', 'html', 'json'] },
      noteIds: SCHEMA.ids(10000),
      filter: SCHEMA.filter,
      folderId: SCHEMA.folderId,
      query: SCHEMA.query,
      sortOrder: SCHEMA.sortOrder,
      starredFirst: SCHEMA.starredFirst
    }, ['format'], READ_ONLY),
  toolDef('import_notes',
    'Import notes from txt, html or json content (max 64000000 characters). TXT/HTML files with several notes are split like in the app (own exports, KreoSoft HTML, separators, headings); imported notes get new IDs, duplicate titles a " (2)" suffix, and folderId applies to txt/html imports. JSON content is restored as a backup merge (DESTRUCTIVE: newer tombstones in it can delete existing notes/folders/attachments). Returns {importedCount, noteIds, notes} for txt/html or the restore result for json.',
    {
      format: { type: 'string', enum: ['txt', 'html', 'json'] },
      content: { type: 'string', minLength: 1, maxLength: MAX_IMPORT_CHARS },
      fileName: { type: 'string', maxLength: 255 },
      folderId: SCHEMA.folderId
    }, ['format', 'content'], WRITE),
  toolDef('export_backup',
    'Export a full backup (format mynotes-clone-backup v2) with all notes, folders, attachments (metadata plus base64 content), tombstones and non-secret settings; never contains a token. Returns {filename, mimeType, exportedAt, noteCount, folderCount, byteLength, content}; content is limited to 64000000 characters.',
    {}, [], READ_ONLY),
  toolDef('restore_backup',
    'DESTRUCTIVE: restore a backup (format version 1 or 2) given as content (JSON string) or backup (object) by merging: newer updatedAt wins per id, existing items are kept except those deleted by a newer tombstone in the backup, attachments are restored with their files (tombstoned notes/attachments are not resurrected), and valid settings (sortOrder/starredFirst/autoBackupEnabled) are applied; syncUrl/token are ignored. Returns added/updated/skipped/deleted counts (total and per notes/folders/attachments) and settingsApplied.',
    {
      content: { type: 'string', minLength: 1, maxLength: MAX_IMPORT_CHARS },
      backup: {
        type: 'object',
        description: 'Parsed backup object; alternative to content. Give exactly one of content/backup.'
      }
    }, [], DESTRUCTIVE),

  // --- app settings ---
  toolDef('get_app_settings',
    'Get the shared app settings {sortOrder, starredFirst, autoBackupEnabled, updatedAt, version} that sync with the phone.',
    {}, [], READ_ONLY),
  toolDef('set_app_settings',
    'Change app settings (at least one of sortOrder, starredFirst, autoBackupEnabled); the change syncs to the phone at its next synchronization. Returns the new settings.',
    {
      sortOrder: SCHEMA.sortOrder,
      starredFirst: SCHEMA.starredFirst,
      autoBackupEnabled: { type: 'boolean' }
    }, [], WRITE),

  // --- phone commands ---
  toolDef('request_phone_sync',
    `Ask the phone to synchronize soon by queueing a sync command (expiresInMinutes 5..10080, default 1440). ${PHONE_COMMAND_NOTE} Returns the command plus a note.`,
    { expiresInMinutes: { type: 'integer', minimum: 5, maximum: 10080, default: 1440 } },
    [], WRITE),
  toolDef('request_phone_backup',
    `Ask the phone to run its daily backup soon by queueing a backup command (expiresInMinutes 5..10080, default 1440). ${PHONE_COMMAND_NOTE} Returns the command plus a note.`,
    { expiresInMinutes: { type: 'integer', minimum: 5, maximum: 10080, default: 1440 } },
    [], WRITE),
  toolDef('list_phone_commands',
    'List queued/finished phone commands, newest first, optionally filtered by status, as {items, total, limit, offset, hasMore}. Expired pending commands are reported as expired.',
    {
      status: { type: 'string', enum: COMMAND_STATUSES },
      limit: SCHEMA.limit,
      offset: SCHEMA.offset
    }, [], READ_ONLY),
  toolDef('get_phone_command',
    'Get one phone command by id with its status (pending/done/failed/expired/cancelled), result and error.',
    { id: SCHEMA.id }, ['id'], READ_ONLY),
  toolDef('cancel_phone_command',
    'Cancel a still-pending phone command by id; fails when the command is not pending. Returns the cancelled command.',
    { id: SCHEMA.id }, ['id'], WRITE)
];

function toolOk(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: Array.isArray(data) ? { items: data } : data
  };
}
function toolErr(message) {
  return { content: [{ type: 'text', text: message }], isError: true };
}

// --------------------------------------------------------- argument validation

function assertOnlyKeys(args, allowed) {
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new Error(`Unknown argument: ${key}`);
  }
}

function requireIdArg(args, field = 'id') {
  if (!validId(args[field])) throw new Error(`${field} must be a valid id string`);
  return args[field];
}

function getNoteOrThrow(id) {
  const note = db.notes.find((n) => n.id === id);
  if (!note) throw new Error(`Note not found: ${id}`);
  return note;
}

function getFolderOrThrow(id) {
  const folder = db.folders.find((f) => f.id === id);
  if (!folder) throw new Error(`Folder not found: ${id}`);
  return folder;
}

function validateFolderIdValue(value, field = 'folderId') {
  if (value === null) return null;
  if (!validId(value)) throw new Error(`${field} must be a folder id or null`);
  if (!folderExists(value)) throw new Error(`Folder not found: ${value}`);
  return value;
}

function validateReminderValue(value, field = 'reminderAt') {
  if (value === null) return null;
  if (!validTimestamp(value)) throw new Error(`${field} must be epoch milliseconds or null`);
  return value;
}

function validateBoolean(value, field) {
  if (typeof value !== 'boolean') throw new Error(`${field} must be a boolean`);
  return value;
}

function validateIntRange(value, field, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function validatePagination(args) {
  const limit = args.limit === undefined ? 100 : validateIntRange(args.limit, 'limit', 1, 1000);
  const offset = args.offset === undefined ? 0 : validateIntRange(args.offset, 'offset', 0, 1000000);
  return { limit, offset };
}

function paginate(items, limit, offset) {
  return {
    items: items.slice(offset, offset + limit),
    total: items.length,
    limit,
    offset,
    hasMore: offset + limit < items.length
  };
}

function validateIdArray(value, field, max) {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of ids`);
  if (value.length < 1) throw new Error(`${field} must contain at least one id`);
  if (value.length > max) throw new Error(`${field} must contain at most ${max} ids`);
  for (const id of value) {
    if (!validId(id)) throw new Error(`${field} contains an invalid id: ${JSON.stringify(id)}`);
  }
  return [...new Set(value)]; // deduplicate, keep first-seen order
}

/**
 * Validates filter/folderId/sortOrder/starredFirst arguments shared by
 * list_notes, search_notes and export_notes. Sort defaults come from the
 * app settings.
 */
function validateListOptions(args) {
  const filter = args.filter === undefined ? 'all' : args.filter;
  if (!NOTE_FILTERS.includes(filter)) {
    throw new Error(`filter must be one of: ${NOTE_FILTERS.join(', ')}`);
  }
  const hasFolderId = args.folderId !== undefined;
  let folderId = null;
  if (hasFolderId) {
    if (args.folderId !== null && !validId(args.folderId)) {
      throw new Error('folderId must be a folder id or null');
    }
    folderId = args.folderId;
  }
  if (filter === 'folder' && folderId === null) {
    throw new Error("filter 'folder' requires a non-null folderId");
  }
  if (filter === 'no_folder' && hasFolderId && folderId !== null) {
    throw new Error("filter 'no_folder' cannot be combined with a non-null folderId");
  }
  const sortOrder = args.sortOrder === undefined ? db.settings.sortOrder : args.sortOrder;
  if (!SORT_ORDERS.includes(sortOrder)) {
    throw new Error(`sortOrder must be one of: ${SORT_ORDERS.join(', ')}`);
  }
  const starredFirst = args.starredFirst === undefined
    ? db.settings.starredFirst
    : validateBoolean(args.starredFirst, 'starredFirst');
  return { filter, folderId, hasFolderId, sortOrder, starredFirst };
}

/** Validates note fields for create/bulk_create; returns clean fields. */
function validateNoteFields(input, fieldPrefix = '') {
  if (!isObject(input)) throw new Error(`${fieldPrefix || 'note'} must be an object`);
  assertOnlyKeys(input, ['title', 'content', 'folderId', 'isStarred', 'reminderAt']);
  if (input.title === undefined) throw new Error(`${fieldPrefix}title is required`);
  if (input.content === undefined) throw new Error(`${fieldPrefix}content is required`);
  return {
    title: cleanString(input.title, MAX_TITLE, `${fieldPrefix}title`),
    content: cleanString(input.content, MAX_CONTENT, `${fieldPrefix}content`),
    folderId: input.folderId === undefined ? null : validateFolderIdValue(input.folderId),
    isStarred: input.isStarred === undefined ? false : validateBoolean(input.isStarred, 'isStarred'),
    reminderAt: input.reminderAt === undefined ? null : validateReminderValue(input.reminderAt)
  };
}

function createNoteFromFields(fields, at = now()) {
  const note = { id: uuid(), ...fields, createdAt: at, updatedAt: at };
  db.notes.push(note);
  return note;
}

function reminderResult(note, previousReminderAt) {
  return { note: clone(note), previousReminderAt, reminderAt: note.reminderAt };
}

// ------------------------------------------------------------------- handlers

function handleToolCall(name, rawArgs) {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isObject(args)) throw new Error('Tool arguments must be an object');
  switch (name) {
    case 'create_note': {
      const fields = validateNoteFields(args);
      const note = createNoteFromFields(fields);
      saveDb();
      return toolOk(clone(note));
    }
    case 'update_note': {
      assertOnlyKeys(args, ['id', 'title', 'content', 'folderId', 'isStarred', 'reminderAt']);
      const note = getNoteOrThrow(requireIdArg(args));
      const fields = ['title', 'content', 'folderId', 'isStarred', 'reminderAt']
        .filter((key) => args[key] !== undefined);
      if (fields.length === 0) {
        throw new Error('update_note requires at least one field to update besides id');
      }
      const candidate = { ...note };
      if (args.title !== undefined) candidate.title = cleanString(args.title, MAX_TITLE, 'title');
      if (args.content !== undefined) candidate.content = cleanString(args.content, MAX_CONTENT, 'content');
      if (args.folderId !== undefined) candidate.folderId = validateFolderIdValue(args.folderId);
      if (args.isStarred !== undefined) candidate.isStarred = validateBoolean(args.isStarred, 'isStarred');
      if (args.reminderAt !== undefined) candidate.reminderAt = validateReminderValue(args.reminderAt);
      candidate.updatedAt = Math.max(now(), note.updatedAt + 1);
      Object.assign(note, normalizeNote(candidate));
      saveDb();
      return toolOk(clone(note));
    }
    case 'delete_note': {
      assertOnlyKeys(args, ['id']);
      const id = requireIdArg(args);
      const existed = db.notes.some((n) => n.id === id);
      deleteNoteById(id);
      saveDb();
      return toolOk({ deleted: existed, id });
    }
    case 'get_note': {
      assertOnlyKeys(args, ['id']);
      return toolOk(noteWithAttachmentCount(getNoteOrThrow(requireIdArg(args))));
    }
    case 'search_notes': {
      assertOnlyKeys(args, ['query', 'filter', 'folderId', 'sortOrder', 'starredFirst', 'limit', 'offset']);
      const query = cleanString(args.query, 500, 'query');
      const newArgs = ['filter', 'folderId', 'sortOrder', 'starredFirst', 'limit', 'offset']
        .some((key) => args[key] !== undefined);
      if (!newArgs) {
        // Legacy shape: plain array. Matching is the new diacritics-free
        // multi-word search over title/content/folder name.
        return toolOk(db.notes.filter((n) => noteMatchesSearch(n, query)).map(noteWithAttachmentCount));
      }
      const options = validateListOptions(args);
      const { limit, offset } = validatePagination(args);
      const items = selectNotes({ ...options, query })
        .sort(noteComparator(options.sortOrder, options.starredFirst));
      const page = paginate(items, limit, offset);
      page.items = page.items.map(noteWithAttachmentCount);
      return toolOk(page);
    }
    case 'list_notes': {
      assertOnlyKeys(args, ['filter', 'folderId', 'sortOrder', 'starredFirst', 'limit', 'offset']);
      const newArgs = ['filter', 'sortOrder', 'starredFirst', 'limit', 'offset']
        .some((key) => args[key] !== undefined);
      if (!newArgs) {
        // Legacy shape: plain array, most recently updated first.
        let result = [...db.notes].sort((a, b) => b.updatedAt - a.updatedAt);
        if (args.folderId !== undefined) {
          if (args.folderId !== null && !validId(args.folderId)) {
            throw new Error('folderId must be a folder id or null');
          }
          result = result.filter((n) => n.folderId === args.folderId);
        }
        return toolOk(result.map(noteWithAttachmentCount));
      }
      const options = validateListOptions(args);
      const { limit, offset } = validatePagination(args);
      const items = selectNotes(options)
        .sort(noteComparator(options.sortOrder, options.starredFirst));
      const page = paginate(items, limit, offset);
      page.items = page.items.map(noteWithAttachmentCount);
      return toolOk(page);
    }
    case 'list_folders': {
      assertOnlyKeys(args, []);
      return toolOk(
        [...db.folders]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(folderWithCount)
      );
    }
    case 'create_folder': {
      assertOnlyKeys(args, ['name']);
      const name = cleanString(args.name, MAX_NAME, 'name').trim();
      if (!name) throw new Error('name must not be empty');
      const folder = normalizeFolder({ id: uuid(), name, createdAt: now(), updatedAt: now() });
      db.folders.push(folder);
      saveDb();
      return toolOk(clone(folder));
    }
    case 'delete_folder': {
      assertOnlyKeys(args, ['id']);
      const id = requireIdArg(args);
      const existed = db.folders.some((f) => f.id === id);
      deleteFolderById(id);
      saveDb();
      return toolOk({ deleted: existed, id });
    }
    case 'update_folder': {
      assertOnlyKeys(args, ['id', 'name']);
      const folder = getFolderOrThrow(requireIdArg(args));
      const name = cleanString(args.name, MAX_NAME, 'name').trim();
      if (!name) throw new Error('name must not be empty');
      folder.name = name;
      touch(folder);
      saveDb();
      return toolOk(folderWithCount(folder));
    }
    case 'get_folder': {
      assertOnlyKeys(args, ['id']);
      return toolOk(folderWithCount(getFolderOrThrow(requireIdArg(args))));
    }
    case 'bulk_create_notes': {
      assertOnlyKeys(args, ['notes']);
      if (!Array.isArray(args.notes)) throw new Error('notes must be an array');
      if (args.notes.length < 1) throw new Error('notes must contain at least one note');
      if (args.notes.length > 100) throw new Error('notes must contain at most 100 notes');
      // Validate everything before mutating.
      const allFields = args.notes.map((input, index) =>
        validateNoteFields(input, `notes[${index}].`));
      const at = now();
      const created = allFields.map((fields) => clone(createNoteFromFields(fields, at)));
      saveDb();
      return toolOk({ created, count: created.length });
    }
    case 'bulk_update_notes': {
      assertOnlyKeys(args, ['ids', 'patch']);
      const ids = validateIdArray(args.ids, 'ids', 500);
      if (!isObject(args.patch)) throw new Error('patch must be an object');
      assertOnlyKeys(args.patch, ['folderId', 'isStarred', 'reminderAt']);
      const patchKeys = Object.keys(args.patch);
      if (patchKeys.length === 0) {
        throw new Error('patch must contain at least one of folderId, isStarred, reminderAt');
      }
      const patch = {};
      if (args.patch.folderId !== undefined) patch.folderId = validateFolderIdValue(args.patch.folderId, 'patch.folderId');
      if (args.patch.isStarred !== undefined) patch.isStarred = validateBoolean(args.patch.isStarred, 'patch.isStarred');
      if (args.patch.reminderAt !== undefined) patch.reminderAt = validateReminderValue(args.patch.reminderAt, 'patch.reminderAt');
      const results = [];
      let updatedCount = 0;
      for (const id of ids) {
        const note = db.notes.find((n) => n.id === id);
        if (!note) {
          results.push({ id, ok: false, error: `Note not found: ${id}` });
          continue;
        }
        Object.assign(note, patch);
        touch(note);
        updatedCount += 1;
        results.push({ id, ok: true, note: clone(note) });
      }
      saveDb();
      return toolOk({ results, updatedCount, failedCount: ids.length - updatedCount });
    }
    case 'bulk_delete_notes': {
      assertOnlyKeys(args, ['ids']);
      const ids = validateIdArray(args.ids, 'ids', 500);
      const results = [];
      let deletedCount = 0;
      for (const id of ids) {
        if (!db.notes.some((n) => n.id === id)) {
          results.push({ id, ok: false, error: `Note not found: ${id}` });
          continue;
        }
        deleteNoteById(id);
        deletedCount += 1;
        results.push({ id, ok: true });
      }
      saveDb();
      return toolOk({ results, deletedCount, failedCount: ids.length - deletedCount });
    }
    case 'duplicate_note': {
      assertOnlyKeys(args, ['id', 'includeReminder']);
      const source = getNoteOrThrow(requireIdArg(args));
      const includeReminder = args.includeReminder === undefined
        ? false
        : validateBoolean(args.includeReminder, 'includeReminder');
      const suffix = ' (kópia)';
      const baseTitle = source.title.trim() === '' ? 'Bez názvu' : source.title;
      const title = baseTitle.length + suffix.length > MAX_TITLE
        ? baseTitle.substring(0, MAX_TITLE - suffix.length) + suffix
        : baseTitle + suffix;
      const at = now();
      const note = {
        id: uuid(),
        title,
        content: source.content,
        folderId: source.folderId,
        createdAt: at,
        updatedAt: at,
        isStarred: source.isStarred,
        reminderAt: includeReminder ? source.reminderAt : null
      };
      db.notes.push(note);
      for (const sourceAttachment of attachmentsForNote(source.id)) {
        const copy = {
          id: uuid(),
          noteId: note.id,
          name: sourceAttachment.name,
          mimeType: sourceAttachment.mimeType,
          size: sourceAttachment.size,
          createdAt: at,
          updatedAt: at
        };
        const buffer = readAttachmentFile(sourceAttachment.id);
        if (buffer) writeAttachmentFile(copy.id, buffer);
        db.attachments.push(copy);
      }
      saveDb();
      return toolOk(noteWithAttachmentCount(note));
    }
    case 'list_attachments': {
      assertOnlyKeys(args, ['noteId']);
      let attachments = [...db.attachments];
      if (args.noteId !== undefined) {
        const noteId = requireIdArg(args, 'noteId');
        attachments = attachments.filter((a) => a.noteId === noteId);
      }
      attachments.sort((a, b) =>
        a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return toolOk({ attachments: attachments.map(clone), total: attachments.length });
    }
    case 'add_attachment': {
      assertOnlyKeys(args, ['noteId', 'name', 'mimeType', 'contentBase64']);
      const note = getNoteOrThrow(requireIdArg(args, 'noteId'));
      const name = normalizeAttachmentName(args.name, 'name');
      const mimeType = normalizeMimeType(args.mimeType, 'mimeType');
      const buffer = decodeBase64Strict(args.contentBase64);
      const at = now();
      const attachment = {
        id: uuid(), noteId: note.id, name, mimeType,
        size: buffer.length, createdAt: at, updatedAt: at
      };
      writeAttachmentFile(attachment.id, buffer);
      db.attachments.push(attachment);
      saveDb();
      return toolOk(clone(attachment));
    }
    case 'get_attachment': {
      assertOnlyKeys(args, ['id']);
      const id = requireIdArg(args);
      const attachment = db.attachments.find((a) => a.id === id);
      if (!attachment) throw new Error(`Attachment not found: ${id}`);
      const buffer = readAttachmentFile(id);
      if (!buffer) throw new Error(`Attachment file not found on server: ${id}`);
      return toolOk({ ...clone(attachment), contentBase64: buffer.toString('base64') });
    }
    case 'delete_attachment': {
      assertOnlyKeys(args, ['id']);
      const id = requireIdArg(args);
      const deleted = deleteAttachmentById(id);
      saveDb();
      return toolOk({ deleted, id });
    }
    case 'get_counts': {
      assertOnlyKeys(args, []);
      return toolOk(noteCounts());
    }
    case 'get_status': {
      assertOnlyKeys(args, []);
      refreshCommands();
      const pending = pendingCommands();
      return toolOk({
        counts: noteCounts(),
        settings: clone(db.settings),
        lastPhoneSyncAt: db.lastPhoneSyncAt,
        deviceStatus: clone(db.deviceStatus),
        pendingCommandCount: pending.length,
        pendingCommands: pending,
        serverTime: now(),
        backendVersion: BACKEND_VERSION
      });
    }
    case 'set_reminder': {
      assertOnlyKeys(args, ['id', 'reminderAt']);
      const note = getNoteOrThrow(requireIdArg(args));
      if (args.reminderAt === undefined || args.reminderAt === null) {
        throw new Error('reminderAt is required (epoch milliseconds); use clear_reminder to remove a reminder');
      }
      const previousReminderAt = note.reminderAt;
      note.reminderAt = validateReminderValue(args.reminderAt);
      touch(note);
      saveDb();
      return toolOk(reminderResult(note, previousReminderAt));
    }
    case 'clear_reminder': {
      assertOnlyKeys(args, ['id']);
      const note = getNoteOrThrow(requireIdArg(args));
      const previousReminderAt = note.reminderAt;
      if (note.reminderAt !== null) {
        note.reminderAt = null;
        touch(note);
        saveDb();
      }
      return toolOk(reminderResult(note, previousReminderAt));
    }
    case 'complete_reminder': {
      assertOnlyKeys(args, ['id']);
      const note = getNoteOrThrow(requireIdArg(args));
      if (note.reminderAt === null) throw new Error(`Note has no reminder to complete: ${note.id}`);
      const previousReminderAt = note.reminderAt;
      note.reminderAt = null;
      touch(note);
      saveDb();
      return toolOk(reminderResult(note, previousReminderAt));
    }
    case 'snooze_reminder': {
      assertOnlyKeys(args, ['id', 'minutes', 'reminderAt']);
      const note = getNoteOrThrow(requireIdArg(args));
      const hasMinutes = args.minutes !== undefined;
      const hasReminderAt = args.reminderAt !== undefined;
      if (hasMinutes === hasReminderAt) {
        throw new Error('snooze_reminder requires exactly one of minutes or reminderAt');
      }
      const previousReminderAt = note.reminderAt;
      note.reminderAt = hasMinutes
        ? now() + validateIntRange(args.minutes, 'minutes', 1, 10080) * 60000
        : validateReminderValue(args.reminderAt);
      if (note.reminderAt === null) throw new Error('reminderAt must be epoch milliseconds');
      touch(note);
      saveDb();
      return toolOk(reminderResult(note, previousReminderAt));
    }
    case 'list_reminders': {
      assertOnlyKeys(args, ['includePast', 'limit', 'offset']);
      const includePast = args.includePast === undefined
        ? true
        : validateBoolean(args.includePast, 'includePast');
      const { limit, offset } = validatePagination(args);
      const at = now();
      const items = db.notes
        .filter((n) => n.reminderAt !== null && n.reminderAt !== undefined)
        .filter((n) => includePast || n.reminderAt >= at)
        .sort((a, b) =>
          a.reminderAt - b.reminderAt ||
          b.updatedAt - a.updatedAt ||
          compareNoteTitles(a, b) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const page = paginate(items, limit, offset);
      page.items = page.items.map(clone);
      return toolOk(page);
    }
    case 'export_notes': {
      assertOnlyKeys(args, ['format', 'noteIds', 'filter', 'folderId', 'query', 'sortOrder', 'starredFirst']);
      const format = args.format;
      if (!['txt', 'html', 'json'].includes(format)) {
        throw new Error("format must be one of: txt, html, json");
      }
      const hasSelection = ['filter', 'folderId', 'query'].some((k) => args[k] !== undefined);
      let notes;
      let includeTombstones = false;
      if (args.noteIds !== undefined) {
        if (hasSelection) {
          throw new Error('noteIds cannot be combined with filter, folderId or query');
        }
        const ids = validateIdArray(args.noteIds, 'noteIds', 10000);
        const missing = ids.filter((id) => !db.notes.some((n) => n.id === id));
        if (missing.length > 0) {
          throw new Error(`Notes not found: ${missing.join(', ')}`);
        }
        notes = ids.map((id) => db.notes.find((n) => n.id === id));
        if (args.sortOrder !== undefined || args.starredFirst !== undefined) {
          const options = validateListOptions(args);
          notes = [...notes].sort(noteComparator(options.sortOrder, options.starredFirst));
        }
        // Without explicit sort arguments the given noteIds order is kept.
      } else {
        const options = validateListOptions(args);
        const query = args.query === undefined ? undefined : cleanString(args.query, 500, 'query');
        notes = selectNotes({ ...options, query })
          .sort(noteComparator(options.sortOrder, options.starredFirst));
        includeTombstones = options.filter === 'all' && !options.hasFolderId && query === undefined;
      }
      const exportedAt = now();
      let content;
      let mimeType;
      if (format === 'txt') {
        content = exportAllTxt(notes, exportedAt);
        mimeType = 'text/plain; charset=utf-8';
      } else if (format === 'html') {
        content = exportAllHtml(notes, exportedAt);
        mimeType = 'text/html; charset=utf-8';
      } else {
        const referencedFolderIds = new Set(
          notes.map((n) => n.folderId).filter((id) => id !== null)
        );
        const selectedNoteIds = new Set(notes.map((n) => n.id));
        content = serializeBackup({
          notes,
          folders: includeTombstones
            ? db.folders
            : db.folders.filter((f) => referencedFolderIds.has(f.id)),
          deletedNotes: includeTombstones ? db.deletedNotes : [],
          deletedFolders: includeTombstones ? db.deletedFolders : [],
          attachments: db.attachments.filter((a) => selectedNoteIds.has(a.noteId)),
          deletedAttachments: includeTombstones ? db.deletedAttachments : [],
          exportedAt
        });
        mimeType = 'application/json; charset=utf-8';
      }
      checkExportSize(content);
      return toolOk({
        format,
        filename: `moje-kydy-export-${fileStamp(exportedAt)}.${format}`,
        mimeType,
        noteCount: notes.length,
        byteLength: Buffer.byteLength(content, 'utf8'),
        exportedAt,
        content
      });
    }
    case 'import_notes': {
      assertOnlyKeys(args, ['format', 'content', 'fileName', 'folderId']);
      const format = args.format;
      if (!['txt', 'html', 'json'].includes(format)) {
        throw new Error("format must be one of: txt, html, json");
      }
      const content = cleanString(args.content, MAX_IMPORT_CHARS, 'content');
      if (content.length === 0) throw new Error('content must not be empty');
      const fileName = args.fileName === undefined
        ? `import.${format}`
        : cleanString(args.fileName, 255, 'fileName');
      if (format === 'json') {
        if (args.folderId !== undefined) {
          throw new Error('folderId applies only to txt/html imports, not to a json backup restore');
        }
        let parsed;
        try {
          parsed = JSON.parse(content);
        } catch (error) {
          throw new Error(`content is not valid JSON: ${error.message}`);
        }
        const result = restoreBackup(parseBackupObject(parsed));
        saveDb();
        return toolOk({ format, ...result });
      }
      const folderId = args.folderId === undefined
        ? null
        : validateFolderIdValue(args.folderId);
      const imported = (format === 'txt'
        ? parseImportedTextNotes(fileName, content)
        : parseImportedHtmlNotes(fileName, content))
        .filter((n) => n.title.trim() !== '' || n.content.trim() !== '');
      if (imported.length === 0) {
        throw new Error(`No notes found in the ${format} content`);
      }
      if (imported.length > 10000) {
        throw new Error(`Import contains too many notes (${imported.length}, max 10000)`);
      }
      // Duplicate titles get a numeric suffix instead of overwriting.
      const takenTitles = new Set(db.notes.map((n) => n.title.toLowerCase()));
      const at = now();
      const created = imported.map((item, index) => {
        let title = (item.title.trim() === '' ? 'Bez názvu' : item.title)
          .substring(0, MAX_TITLE);
        if (takenTitles.has(title.toLowerCase())) {
          let suffixNumber = 2;
          let candidate;
          do {
            const suffix = ` (${suffixNumber})`;
            candidate = title.substring(0, MAX_TITLE - suffix.length) + suffix;
            suffixNumber += 1;
          } while (takenTitles.has(candidate.toLowerCase()));
          title = candidate;
        }
        takenTitles.add(title.toLowerCase());
        // Slightly increasing timestamps preserve the file order.
        const timestamp = at - (imported.length - 1 - index);
        const note = {
          id: uuid(),
          title,
          content: item.content.substring(0, MAX_CONTENT),
          folderId,
          createdAt: timestamp,
          updatedAt: timestamp,
          isStarred: false,
          reminderAt: null
        };
        db.notes.push(note);
        return note;
      });
      saveDb();
      return toolOk({
        format,
        importedCount: created.length,
        noteIds: created.map((n) => n.id),
        notes: created.map((n) => ({ id: n.id, title: n.title }))
      });
    }
    case 'export_backup': {
      assertOnlyKeys(args, []);
      const exportedAt = now();
      const content = checkExportSize(serializeBackup({
        notes: db.notes,
        folders: db.folders,
        deletedNotes: db.deletedNotes,
        deletedFolders: db.deletedFolders,
        attachments: db.attachments,
        deletedAttachments: db.deletedAttachments,
        exportedAt
      }));
      return toolOk({
        filename: `moje-kydy-zaloha-${fileStamp(exportedAt)}.json`,
        mimeType: 'application/json; charset=utf-8',
        exportedAt,
        noteCount: db.notes.length,
        folderCount: db.folders.length,
        attachmentCount: db.attachments.length,
        byteLength: Buffer.byteLength(content, 'utf8'),
        content
      });
    }
    case 'restore_backup': {
      assertOnlyKeys(args, ['content', 'backup']);
      const hasContent = args.content !== undefined;
      const hasBackup = args.backup !== undefined;
      if (hasContent === hasBackup) {
        throw new Error('restore_backup requires exactly one of content (JSON string) or backup (object)');
      }
      let parsed;
      if (hasContent) {
        const content = cleanString(args.content, MAX_IMPORT_CHARS, 'content');
        try {
          parsed = JSON.parse(content);
        } catch (error) {
          throw new Error(`content is not valid JSON: ${error.message}`);
        }
      } else {
        if (!isObject(args.backup)) throw new Error('backup must be an object');
        if (JSON.stringify(args.backup).length > MAX_IMPORT_CHARS) {
          throw new Error(`backup is too large (max ${MAX_IMPORT_CHARS} characters)`);
        }
        parsed = args.backup;
      }
      const result = restoreBackup(parseBackupObject(parsed));
      saveDb();
      return toolOk(result);
    }
    case 'get_app_settings': {
      assertOnlyKeys(args, []);
      return toolOk(clone(db.settings));
    }
    case 'set_app_settings': {
      assertOnlyKeys(args, ['sortOrder', 'starredFirst', 'autoBackupEnabled']);
      const patch = {};
      if (args.sortOrder !== undefined) {
        if (!SORT_ORDERS.includes(args.sortOrder)) {
          throw new Error(`sortOrder must be one of: ${SORT_ORDERS.join(', ')}`);
        }
        patch.sortOrder = args.sortOrder;
      }
      if (args.starredFirst !== undefined) patch.starredFirst = validateBoolean(args.starredFirst, 'starredFirst');
      if (args.autoBackupEnabled !== undefined) patch.autoBackupEnabled = validateBoolean(args.autoBackupEnabled, 'autoBackupEnabled');
      if (Object.keys(patch).length === 0) {
        throw new Error('set_app_settings requires at least one of sortOrder, starredFirst, autoBackupEnabled');
      }
      const settings = applySettingsPatch(patch);
      saveDb();
      return toolOk(settings);
    }
    case 'request_phone_sync':
    case 'request_phone_backup': {
      assertOnlyKeys(args, ['expiresInMinutes']);
      const expiresInMinutes = args.expiresInMinutes === undefined
        ? 1440
        : validateIntRange(args.expiresInMinutes, 'expiresInMinutes', 5, 10080);
      pruneCommands();
      const createdAt = now();
      const command = {
        id: uuid(),
        type: name === 'request_phone_sync' ? 'sync' : 'backup',
        status: 'pending',
        createdAt,
        expiresAt: createdAt + expiresInMinutes * 60000,
        completedAt: null,
        result: null,
        error: null
      };
      db.phoneCommands.push(command);
      pruneCommands();
      saveDb();
      return toolOk({ ...clone(command), note: PHONE_COMMAND_NOTE });
    }
    case 'list_phone_commands': {
      assertOnlyKeys(args, ['status', 'limit', 'offset']);
      if (args.status !== undefined && !COMMAND_STATUSES.includes(args.status)) {
        throw new Error(`status must be one of: ${COMMAND_STATUSES.join(', ')}`);
      }
      const { limit, offset } = validatePagination(args);
      refreshCommands();
      const items = [...db.phoneCommands]
        .filter((c) => args.status === undefined || c.status === args.status)
        .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1));
      const page = paginate(items, limit, offset);
      page.items = page.items.map(clone);
      return toolOk(page);
    }
    case 'get_phone_command': {
      assertOnlyKeys(args, ['id']);
      const id = requireIdArg(args);
      refreshCommands();
      const command = db.phoneCommands.find((c) => c.id === id);
      if (!command) throw new Error(`Phone command not found: ${id}`);
      return toolOk(clone(command));
    }
    case 'cancel_phone_command': {
      assertOnlyKeys(args, ['id']);
      const id = requireIdArg(args);
      refreshCommands();
      const command = db.phoneCommands.find((c) => c.id === id);
      if (!command) throw new Error(`Phone command not found: ${id}`);
      if (command.status !== 'pending') {
        throw new Error(`Phone command is not pending (status: ${command.status}): ${id}`);
      }
      command.status = 'cancelled';
      command.completedAt = now();
      saveDb();
      return toolOk(clone(command));
    }
    default:
      return toolErr(`Unknown tool: ${name}`);
  }
}

app.get('/mcp', requireToken, (_req, res) => {
  res.set('Allow', 'POST');
  return res.status(405).json({ error: 'method not allowed' });
});

app.post('/mcp', requireToken, (req, res) => {
  const body = req.body;
  if (!isObject(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  }
  const isNotification = !Object.prototype.hasOwnProperty.call(body, 'id');
  if (isNotification) return res.status(202).end();

  const protocolHeader = req.get('mcp-protocol-version');
  if (body.method !== 'initialize' && protocolHeader && !SUPPORTED_PROTOCOLS.includes(protocolHeader)) {
    return res.status(400).json({ jsonrpc: '2.0', id: body.id, error: { code: -32600, message: 'Unsupported MCP protocol version' } });
  }

  try {
    let result;
    switch (body.method) {
      case 'initialize': {
        const requested = body.params && body.params.protocolVersion;
        result = {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'mynotes-clone', version: BACKEND_VERSION },
          instructions:
            'Manage the user\'s Moje kydy notes and folders. IDs are stable UUIDs. ' +
            'list_notes/search_notes return a plain array with only legacy arguments and ' +
            '{items, total, limit, offset, hasMore} when filter/sort/pagination arguments are used. ' +
            'Timestamps are epoch milliseconds. Notes carry attachmentCount; attachment ' +
            'content travels base64-encoded via add_attachment/get_attachment (25 MB limit). ' +
            'Tools marked DESTRUCTIVE delete data permanently. ' +
            'request_phone_sync/request_phone_backup only queue a command: the phone runs it at its ' +
            'next synchronization, so poll get_phone_command for the result.'
        };
        break;
      }
      case 'ping': result = {}; break;
      case 'tools/list': result = { tools: MCP_TOOLS }; break;
      case 'tools/call': {
        if (!isObject(body.params) || typeof body.params.name !== 'string') {
          return res.json({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'Invalid params' } });
        }
        try {
          result = handleToolCall(body.params.name, body.params.arguments);
        } catch (error) {
          // Tool-level errors (validation, not found, ...) are isError
          // results so agents can read and correct them.
          result = toolErr(error.message);
        }
        break;
      }
      default:
        return res.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: `Method not found: ${body.method}` } });
    }
    return res.json({ jsonrpc: '2.0', id: body.id, result });
  } catch (error) {
    return res.json({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: error.message } });
  }
});

app.use((error, _req, res, _next) => {
  if (error && error.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
  if (error && error.type === 'entity.too.large') return res.status(413).json({ error: 'payload too large' });
  console.error('Unhandled error:', error && error.message);
  return res.status(500).json({ error: 'internal error' });
});

if (require.main === module) {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`Moje kydy backend ${BACKEND_VERSION} listening on port ${PORT}`);
  });
  // Graceful shutdown (add-on stop/update, Render redeploy): stop accepting
  // new connections, let in-flight requests finish, then exit. Data writes
  // are synchronous and atomic, so nothing is lost.
  let shuttingDown = false;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`Received ${signal}, shutting down...`);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
}

module.exports = { app };
