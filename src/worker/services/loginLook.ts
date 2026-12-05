// The sign-in page background. The admin picks one of the designs; every user sees it.
// Kept in the settings table (not in the code), so a change applies at once to everyone.
import { batch, one } from '../db';
import { auditStatement } from './audit';
import { bad, type Obj } from './masters';

const KEY = 'login_look_json';
export const LOGIN_BACKGROUNDS = [1, 2, 3, 4, 5] as const;
export type LoginLook = { background: number };
const DEFAULT: LoginLook = { background: 1 };

export async function getLoginLook(db: D1Database): Promise<LoginLook> {
  const r = await one<{ value: string }>(db, `SELECT value FROM settings WHERE key = ?`, KEY);
  try {
    const v = r ? (JSON.parse(r.value) as Partial<LoginLook>) : {};
    return (LOGIN_BACKGROUNDS as readonly number[]).includes(v.background as number) ? { background: v.background as number } : DEFAULT;
  } catch {
    return DEFAULT;
  }
}

export async function setLoginLook(db: D1Database, actorId: number, body: Obj): Promise<LoginLook> {
  const n = body.background;
  if (typeof n !== 'number' || !(LOGIN_BACKGROUNDS as readonly number[]).includes(n)) throw bad('the background must be one of 1 to 5');
  const look: LoginLook = { background: n };
  await batch(db, [
    db.prepare(`INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(KEY, JSON.stringify(look)),
    auditStatement(db, actorId, 'login_look.set', {}, look),
  ]);
  return look;
}
