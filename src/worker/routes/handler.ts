// Shared by the admin route modules: ApiError becomes its JSON response.
import type { Context } from 'hono';
import type { AppEnv } from '../auth';
import { placeOf, recordError } from '../services/monitor';
import { ApiError, asObject } from '../services/masters';

export type Ctx = Context<AppEnv>;
export const p = (c: Ctx, name: string): string => c.req.param(name) ?? '';

/** Wraps a handler: ApiError becomes its JSON response, anything else propagates. */
export const h = (fn: (c: Ctx, db: D1Database, actor: number, body: () => Promise<Record<string, unknown>>) => Promise<Response>) =>
  async (c: Ctx): Promise<Response> => {
    try {
      const body = async () => asObject(await c.req.json().catch(() => null));
      return await fn(c, c.env.DB, c.var.user.id, body);
    } catch (e) {
      if (e instanceof ApiError) return c.json(e.body, e.status);
      // Anything else: a 500 that still says what failed, so the screen can show it.
      console.error(e);
      await recordError(c.env, { source: 'server', place: `${c.req.method} ${placeOf(c.req.path)}`, error: e, userId: c.var.user?.id });
      const detail = e instanceof Error ? e.message.slice(0, 300) : String(e).slice(0, 300);
      return c.json({ error: 'server_error', detail }, 500);
    }
  };
