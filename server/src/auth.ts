import bcrypt from "bcryptjs";
import { SignJWT, jwtVerify } from "jose";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";
import { newId } from "./model.ts";

const SECRET = new TextEncoder().encode(process.env.JWT_SECRET ?? "dev-only-jwt-secret-change-me");

export interface User { id: string; email: string; name: string }

export async function signup(db: Db, email: string, password: string, name: string): Promise<User> {
  email = String(email ?? "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error("Enter a valid email");
  if (String(password ?? "").length < 8) throw new Error("Password must be at least 8 characters");
  const exists = await db.query("SELECT 1 FROM users WHERE email=$1", [email]);
  if (exists.rows.length) throw new Error("An account with that email already exists");
  const u: User = { id: newId(), email, name: String(name ?? "").trim().slice(0, 80) };
  await db.query("INSERT INTO users (id, email, pw, name, created_at) VALUES ($1,$2,$3,$4,$5)", [u.id, u.email, await bcrypt.hash(password, 10), u.name, Date.now()]);
  return u;
}

// ---------- login throttling: 10 failures per email per 15 minutes, 50 per IP ----------
const WINDOW_MS = 15 * 60_000;
const fails = new Map<string, { n: number; since: number }>();
const over = (key: string, max: number) => { const f = fails.get(key); return !!f && Date.now() - f.since < WINDOW_MS && f.n >= max; };
const bump = (key: string) => {
  const f = fails.get(key);
  if (!f || Date.now() - f.since >= WINDOW_MS) fails.set(key, { n: 1, since: Date.now() }); else f.n++;
  if (fails.size > 50_000) for (const [k, v] of fails) if (Date.now() - v.since >= WINDOW_MS) fails.delete(k);
};
export const resetLoginThrottle = () => fails.clear();
const tooMany = () => Object.assign(new Error("Too many sign-in attempts. Wait 15 minutes and try again."), { status: 429 });

// A real hash to compare against when the email doesn't exist, so response time doesn't reveal which emails have accounts.
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 10);

export async function login(db: Db, email: string, password: string, ip = "?"): Promise<User> {
  email = String(email ?? "").trim().toLowerCase();
  if (over("e:" + email, 10) || over("i:" + ip, 50)) throw tooMany();
  const r = await db.query("SELECT id, email, name, pw FROM users WHERE email=$1", [email]);
  const row = r.rows[0];
  const ok = await bcrypt.compare(String(password ?? ""), row?.pw ?? DUMMY_HASH);
  if (!row || !ok) { bump("e:" + email); bump("i:" + ip); throw new Error("Wrong email or password"); }
  fails.delete("e:" + email);
  return { id: row.id, email: row.email, name: row.name };
}

export const issueToken = (u: User) => new SignJWT({ sub: u.id, email: u.email }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("30d").sign(SECRET);
export async function verifyToken(token: string): Promise<string | null> {
  try { return (await jwtVerify(token, SECRET)).payload.sub ?? null; } catch { return null; }
}

/** Stripe webhook signature check (t=…,v1=…). */
export function verifyStripeSig(raw: string, header: string | undefined, secret: string, toleranceSec = 300): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map(p => p.split("=") as [string, string]));
  const t = Number(parts.t); if (!t || Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  const sigs = header.split(",").filter(p => p.startsWith("v1=")).map(p => p.slice(3));
  return sigs.some(s => s.length === expected.length && timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

/** Shopify OAuth callback HMAC check. */
export function verifyShopifyHmac(query: Record<string, string>, secret: string): boolean {
  const { hmac, signature: _s, ...rest } = query;
  if (!hmac) return false;
  const msg = Object.keys(rest).sort().map(k => `${k}=${rest[k]}`).join("&");
  const expected = createHmac("sha256", secret).update(msg).digest("hex");
  return hmac.length === expected.length && timingSafeEqual(Buffer.from(hmac), Buffer.from(expected));
}
