import { lookup } from "node:dns/promises";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import type { Category, Connection, Order, Product, State } from "../model.ts";

export interface Field { key: string; label: string; secret?: boolean; placeholder?: string; help?: string; optional?: boolean; multiline?: boolean }
export interface ToolSpec {
  name: string; description: string; input_schema: any;
  /** null = read-only (always allowed). Otherwise the action goes through the business's rules for this category. */
  category: Category | null;
  amountUsd?: (input: any, ctx: Ctx) => number;
  summary?: (input: any, ctx: Ctx) => string;
}
export interface Ctx { conn: Connection; secrets: Record<string, string>; state: State }
export interface ExecResult { text: string; patch?: (s: State) => void }
export interface ConnectorDef {
  type: string; label: string; blurb: string; group: "Store" | "Payments" | "Shipping" | "Messaging" | "Universal";
  fields: Field[]; oauth?: "shopify";
  docsUrl?: string;
  /** Validate credentials; may return info to show and tools to cache (MCP). */
  connect(ctx: Ctx): Promise<{ info?: Record<string, string>; tools?: Connection["tools"] }>;
  tools(conn: Connection): ToolSpec[];
  execute(ctx: Ctx, tool: string, input: any): Promise<ExecResult>;
  sync?(ctx: Ctx): Promise<{ orders?: Order[]; products?: Product[] }>;
}

// ---------- HTTP with a test hook and SSRF protection ----------
export type FakeFetch = (url: string, init: RequestInit) => Promise<{ status: number; body: any; headers?: Record<string, string> }>;
let fake: FakeFetch | null = null;
export const setFakeFetch = (f: FakeFetch | null) => { fake = f; };

export class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

export async function http(url: string, init: RequestInit & { json?: any; form?: Record<string, any>; userUrl?: boolean; timeoutMs?: number } = {}) {
  const headers = new Headers(init.headers);
  let body = init.body;
  if (init.json !== undefined) { headers.set("content-type", "application/json"); body = JSON.stringify(init.json); }
  if (init.form) { headers.set("content-type", "application/x-www-form-urlencoded"); body = formEncode(init.form); }
  const req: RequestInit = { ...init, headers, body };
  if (fake) {
    const r = await fake(url, { ...req, headers: Object.fromEntries(headers.entries()) as any });
    const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return finish(url, r.status, text, new Headers(r.headers ?? {}));
  }
  const signal = AbortSignal.timeout(init.timeoutMs ?? 45_000);
  if (init.userUrl) {
    // Check the URL now, then check every address again at connect time (stops DNS rebinding:
    // a host that resolves to a public IP for the check and a private one for the request).
    await assertPublicUrl(url);
    const res = await undiciFetch(url, { ...(req as any), redirect: "manual", signal, dispatcher: safeAgent() });
    return finish(url, res.status, await res.text(), res.headers as unknown as Headers);
  }
  const res = await fetch(url, { ...req, redirect: "follow", signal });
  return finish(url, res.status, await res.text(), res.headers);
}

function finish(url: string, status: number, text: string, headers: Headers) {
  let json: any = undefined; try { json = text ? JSON.parse(text) : undefined; } catch { /* not json */ }
  if (status >= 400) {
    const msg = json?.error?.message ?? json?.errors?.[0]?.message ?? json?.message ?? json?.detail ?? (typeof json?.errors === "string" ? json.errors : "") ?? "";
    throw new HttpError(status, `${new URL(url).host} returned ${status}${msg ? `: ${String(msg).slice(0, 300)}` : ""}`);
  }
  return { status, text, json, headers };
}

export function formEncode(obj: Record<string, any>, prefix = ""): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") parts.push(formEncode(v, key)); else parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
  }
  return parts.filter(Boolean).join("&");
}

/** Customer-supplied URLs must be public HTTPS hosts, never our own network. */
export async function assertPublicUrl(raw: string) {
  const u = new URL(raw);
  const allowHttp = process.env.ALLOW_HTTP_CONNECTORS === "1";
  if (u.protocol !== "https:" && !(allowHttp && u.protocol === "http:")) throw new Error("Only https:// URLs are allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa)$/i.test(host)) throw new Error("That address is not allowed");
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addrs.length) throw new Error("That address could not be found");
  for (const { address } of addrs) if (isPrivate(address)) throw new Error("That address points to a private network");
}

// Every range that is not ordinary public internet (RFC 6890 special-purpose registries).
const BLOCKED = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) BLOCKED.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32],
  ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) BLOCKED.addSubnet(net, bits, "ipv6");

/** True for loopback, private, link-local (cloud metadata), CGNAT, multicast, reserved, and any IPv6 form of them. */
export function isPrivate(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return BLOCKED.check(ip, "ipv4");
  if (kind !== 6) return true;
  const v4 = embeddedV4(ip);
  if (v4) return BLOCKED.check(v4, "ipv4");
  return BLOCKED.check(ip, "ipv6");
}
/**
 * The IPv4 address inside an IPv4-mapped (::ffff:a.b.c.d, ::ffff:7f00:1), IPv4-compatible (::a.b.c.d)
 * or NAT64 (64:ff9b::a.b.c.d) IPv6 address. NAT64 is checked by its IPv4 rather than blocked outright,
 * so connectors keep working on IPv6-only hosts.
 */
function embeddedV4(ip: string): string | null {
  const g = expandV6(ip); if (!g) return null;
  const v4 = () => `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return v4();
  if (!g.slice(0, 5).every(x => x === 0) || (g[5] !== 0xffff && g[5] !== 0)) return null;
  if (g[5] === 0 && g[6] === 0) return null; // :: and ::1 are handled as IPv6
  return v4();
}
function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase().split("%")[0];
  const dotted = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) { const p = dotted[1].split(".").map(Number); s = s.slice(0, -dotted[1].length) + ((p[0] << 8) | p[1]).toString(16) + ":" + ((p[2] << 8) | p[3]).toString(16); }
  const [l, r] = s.split("::");
  const left = l ? l.split(":") : [], right = r !== undefined && r ? r.split(":") : [];
  const fill = s.includes("::") ? 8 - left.length - right.length : 0;
  const all = [...left, ...Array(fill).fill("0"), ...right].map(g => parseInt(g || "0", 16));
  return all.length === 8 && all.every(n => n >= 0 && n <= 0xffff) ? all : null;
}

/** DNS lookup for outgoing connections to customer URLs: refuses to connect to any private address. */
export function guardedLookup(hostname: string, opts: any, cb: (...a: any[]) => void) {
  dnsLookup(hostname, { ...opts, all: true }, (err, addrs: LookupAddress[]) => {
    if (err) return cb(err);
    const bad = addrs.find(a => isPrivate(a.address));
    if (bad || !addrs.length) return cb(Object.assign(new Error("That address points to a private network"), { code: "EBLOCKED" }));
    if (opts?.all) cb(null, addrs); else cb(null, addrs[0].address, addrs[0].family);
  });
}
let agent: Agent | undefined;
const safeAgent = () => (agent ??= new Agent({ connect: { lookup: guardedLookup as any } }));

// ---------- schema helpers ----------
export const obj = (props: Record<string, any>, required: string[] = []) => ({ type: "object", properties: props, required });
export const str = (description: string, extra: any = {}) => ({ type: "string", description, ...extra });
export const num = (description: string) => ({ type: "number", description });
export const bool = (description: string) => ({ type: "boolean", description });
export const clip = (s: string, n = 12000) => (s.length > n ? s.slice(0, n) + `\n…(${s.length - n} more characters)` : s);
export const money = (n: number, c = "USD") => `${n.toFixed(2)} ${c}`;
