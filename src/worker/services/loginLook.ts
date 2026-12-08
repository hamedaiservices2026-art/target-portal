// The sign-in page background. The admin picks one of the built-in designs (1-5) or an
// image they uploaded; every user sees it. Kept in the settings table (not in the code),
// so a change applies at once to everyone. Each uploaded image has its own settings row.
import { all, batch, one } from '../db';
import { auditStatement } from './audit';
import { bad, type Obj } from './masters';

const KEY = 'login_look_json';
const IMG_PREFIX = 'login_image:';
export const LOGIN_BACKGROUNDS = [1, 2, 3, 4, 5] as const;
export const MAX_LOGIN_IMAGES = 10;
const MAX_IMAGE = 1_400_000; // characters of the data URL (about 1 MB of image; the screen shrinks photos first)

/** background: 1-5 for a built-in design, or the id of an uploaded image. */
export type LoginLook = { background: number | string };
export type LoginImage = { id: string; name: string; uploadedAt: string };
type StoredImage = LoginImage & { data: string };
const DEFAULT: LoginLook = { background: 1 };

const isBuiltIn = (v: unknown): v is number => (LOGIN_BACKGROUNDS as readonly unknown[]).includes(v);
const validId = (v: unknown): v is string => typeof v === 'string' && /^[a-z0-9]{6,24}$/.test(v);

async function readImage(db: D1Database, id: string): Promise<StoredImage | null> {
  if (!validId(id)) return null;
  const r = await one<{ value: string }>(db, `SELECT value FROM settings WHERE key = ?`, IMG_PREFIX + id);
  try { return r ? (JSON.parse(r.value) as StoredImage) : null; } catch { return null; }
}

export async function getLoginLook(db: D1Database): Promise<LoginLook> {
  const r = await one<{ value: string }>(db, `SELECT value FROM settings WHERE key = ?`, KEY);
  let v: Partial<LoginLook> = {};
  try { v = r ? (JSON.parse(r.value) as Partial<LoginLook>) : {}; } catch { /* default */ }
  if (isBuiltIn(v.background)) return { background: v.background };
  if (validId(v.background) && (await readImage(db, v.background))) return { background: v.background };
  return DEFAULT;
}

export async function setLoginLook(db: D1Database, actorId: number, body: Obj): Promise<LoginLook> {
  const n = body.background;
  if (!isBuiltIn(n) && !(validId(n) && (await readImage(db, n)))) throw bad('choose one of the backgrounds on the list');
  const look: LoginLook = { background: n };
  await batch(db, [
    db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(KEY, JSON.stringify(look)),
    auditStatement(db, actorId, 'login_look.set', {}, look),
  ]);
  return look;
}

export async function listLoginImages(db: D1Database): Promise<LoginImage[]> {
  const rows = await all<{ value: string }>(db, `SELECT value FROM settings WHERE key LIKE ? ORDER BY key`, `${IMG_PREFIX}%`);
  const out: LoginImage[] = [];
  for (const r of rows) {
    try { const v = JSON.parse(r.value) as StoredImage; out.push({ id: v.id, name: v.name, uploadedAt: v.uploadedAt }); } catch { /* skip */ }
  }
  return out.sort((a, b) => a.uploadedAt.localeCompare(b.uploadedAt));
}

/** The image itself, for the sign-in page (public). */
export async function loginImageFile(db: D1Database, id: string): Promise<{ type: string; bytes: Uint8Array<ArrayBuffer> } | null> {
  const img = await readImage(db, id);
  const m = img && /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(img.data);
  if (!m) return null;
  const bin = atob(m[2]!);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { type: m[1]!, bytes };
}

/** body: {name, data (a data URL: PNG, JPEG or WebP)}. */
export async function addLoginImage(db: D1Database, actorId: number, body: Obj): Promise<LoginImage> {
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 120) : '';
  if (typeof body.data !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(body.data)) throw bad('the background must be a PNG, JPEG or WebP image');
  if (body.data.length > MAX_IMAGE) throw bad('the image is too large (at most about 1 MB)');
  if ((await listLoginImages(db)).length >= MAX_LOGIN_IMAGES) throw bad(`at most ${MAX_LOGIN_IMAGES} uploaded backgrounds; delete one first`);
  const id = (Date.now().toString(36) + Math.random().toString(36).slice(2, 8)).slice(0, 24);
  const img: StoredImage = { id, name: name || 'Background', uploadedAt: new Date().toISOString(), data: body.data };
  await batch(db, [
    db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?)`).bind(IMG_PREFIX + id, JSON.stringify(img)),
    auditStatement(db, actorId, 'login_image.add', {}, { id, name: img.name }),
  ]);
  return { id, name: img.name, uploadedAt: img.uploadedAt };
}

/** Deleting the image in use puts the sign-in page back on design 1. */
export async function deleteLoginImage(db: D1Database, actorId: number, id: string): Promise<LoginLook> {
  const img = await readImage(db, id);
  if (!img) throw bad('that background does not exist');
  const look = await getLoginLook(db);
  const next = look.background === id ? DEFAULT : look;
  await batch(db, [
    db.prepare(`DELETE FROM settings WHERE key = ?`).bind(IMG_PREFIX + id),
    db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(KEY, JSON.stringify(next)),
    auditStatement(db, actorId, 'login_image.delete', {}, { id, name: img.name }),
  ]);
  return next;
}

// ---------- the portal's name (top bar, sign-in page, browser tab) ----------
// Kept in the settings table, not in the code: empty falls back to the built-in name.
const NAME_KEY = 'portal_name_json';
export type PortalName = { en: string; ar: string; logo?: string | null };
const LOGO_PREFIX = 'portal_logo:';
const MAX_LOGO = 400_000;

export async function getPortalName(db: D1Database): Promise<PortalName> {
  const r = await one<{ value: string }>(db, `SELECT value FROM settings WHERE key = ?`, NAME_KEY);
  let v: Partial<PortalName> = {};
  try { v = r ? (JSON.parse(r.value) as Partial<PortalName>) : {}; } catch { /* default */ }
  return { en: typeof v.en === 'string' ? v.en : '', ar: typeof v.ar === 'string' ? v.ar : '', logo: validId(v.logo) ? v.logo : null };
}

/** body: {en, ar}; an empty name goes back to the built-in one. */
export async function setPortalName(db: D1Database, actorId: number, body: Obj): Promise<PortalName> {
  const clean = (x: unknown) => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim() : '');
  const name: PortalName = { en: clean(body.en), ar: clean(body.ar), logo: (await getPortalName(db)).logo ?? null };
  if (name.en.length > 60 || name.ar.length > 60) throw bad('the name must be 60 characters or fewer');
  await batch(db, [
    db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(NAME_KEY, JSON.stringify(name)),
    auditStatement(db, actorId, 'portal_name.set', {}, name),
  ]);
  return name;
}

// ---------- the logo next to the portal's name (uploaded by the admin, kept in the database) ----------

/** The logo image (public: shown before sign-in too). */
export async function portalLogoFile(db: D1Database, id: string): Promise<{ type: string; bytes: Uint8Array<ArrayBuffer> } | null> {
  if (!validId(id)) return null;
  const r = await one<{ value: string }>(db, `SELECT value FROM settings WHERE key = ?`, LOGO_PREFIX + id);
  let data = '';
  try { data = r ? String((JSON.parse(r.value) as { data?: string }).data ?? '') : ''; } catch { data = ''; }
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(data);
  if (!m) return null;
  const bin = atob(m[2]!);
  const bytes = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { type: m[1]!, bytes };
}

/** body: {data: a PNG, JPEG or WebP data URL} sets the logo; {data: null} removes it. */
export async function setPortalLogo(db: D1Database, actorId: number, body: Obj): Promise<PortalName> {
  const cur = await getPortalName(db);
  const stmts: D1PreparedStatement[] = [];
  if (cur.logo) stmts.push(db.prepare(`DELETE FROM settings WHERE key = ?`).bind(LOGO_PREFIX + cur.logo));
  let logo: string | null = null;
  if (body.data !== null) {
    if (typeof body.data !== 'string' || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(body.data)) throw bad('the logo must be a PNG, JPEG or WebP image');
    if (body.data.length > MAX_LOGO) throw bad('the logo is too large (at most about 300 KB)');
    logo = (Date.now().toString(36) + Math.random().toString(36).slice(2, 8)).slice(0, 24);
    stmts.push(db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?)`).bind(LOGO_PREFIX + logo, JSON.stringify({ id: logo, data: body.data })));
  }
  const next: PortalName = { ...cur, logo };
  stmts.push(
    db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(NAME_KEY, JSON.stringify(next)),
    auditStatement(db, actorId, logo ? 'portal_logo.set' : 'portal_logo.delete', {}, { logo }),
  );
  await batch(db, stmts);
  return next;
}
