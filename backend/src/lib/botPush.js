import { env } from '../config/env.js';

export async function botPost(path, body) {
  if (!env.BOT_API_URL || !env.BOT_API_KEY) return false;
  try {
    const r = await fetch(env.BOT_API_URL.replace(/\/+$/, '') + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-Key': env.BOT_API_KEY },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok;
  } catch (e) {
    console.warn('[botPush]', path, e.message);
    return false;
  }
}