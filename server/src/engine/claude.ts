export interface Usage { input: number; output: number; cacheWrite: number; cacheRead: number; webSearches?: number }
export interface Reply { content: any[]; stopReason: string; usage: Usage }
export class ClaudeError extends Error { constructor(public status: number, msg: string) { super(msg); } }

/**
 * USD per million tokens, from Anthropic's pricing page (platform.claude.com/docs/en/about-claude/pricing).
 * cacheRead is a multiplier on the input price. `long` applies when a request's whole prompt
 * (input + cache writes + cache reads) is over `over` tokens.
 * Override with env PRICES='{"model":[in,out]}' or '{"model":{"input":…,"output":…,"cacheRead":…}}'.
 */
export interface Rate { input: number; output: number; cacheRead: number; long?: { over: number; input: number; output: number } }
const BUILT_IN: Record<string, Rate> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.05 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.05 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.1, long: { over: 100_000, input: 0.5, output: 2.5 } },
};
/** Unknown models are charged at a deliberately high rate so a typo can never make usage look cheaper than it is. */
const FALLBACK: Rate = { input: 5, output: 25, cacheRead: 0.1 };
export const CACHE_WRITE = 1.25; // 5-minute cache writes cost 1.25× input for every model
export const WEB_SEARCH_USD = 0.01; // $10 per 1,000 searches

function parsePrices(raw?: string): Record<string, Rate> {
  if (!raw) return {};
  const out: Record<string, Rate> = {};
  for (const [m, v] of Object.entries(JSON.parse(raw) as Record<string, any>))
    out[m] = Array.isArray(v) ? { input: v[0], output: v[1], cacheRead: 0.1 } : { cacheRead: 0.1, ...v };
  return out;
}
export const RATES: Record<string, Rate> = { ...BUILT_IN, ...parsePrices(process.env.PRICES) };

let fake: ((body: any) => any) | null = null;
export const setFakeClaude = (f: ((body: any) => any) | null) => { fake = f; };

/**
 * Marks the newest message as a cache breakpoint, so each turn of a heartbeat re-reads the whole
 * conversation so far from the prompt cache (cheap) instead of paying full price for it again.
 * Only the copy sent to the API is marked: older turns never keep a marker, so we stay within
 * the 4 breakpoints a request may have (1 for system + tools, 1 here).
 */
export function withCacheBreakpoint(messages: any[]): any[] {
  if (!messages.length) return messages;
  const last = messages[messages.length - 1];
  const blocks = typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...last.content];
  if (!blocks.length) return messages;
  blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: { type: "ephemeral" } };
  return [...messages.slice(0, -1), { ...last, content: blocks }];
}

export async function send(model: string, system: string, messages: any[], tools: any[], maxTokens = 4096): Promise<Reply> {
  const body = {
    model, max_tokens: maxTokens,
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
    messages: withCacheBreakpoint(messages), ...(tools.length ? { tools } : {}),
  };
  let json: any;
  if (fake) json = await fake(structuredClone(body));
  else {
    const key = process.env.ANTHROPIC_API_KEY; if (!key) throw new ClaudeError(500, "Server has no ANTHROPIC_API_KEY");
    const res = await fetch((process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com") + "/v1/messages", {
      method: "POST", signal: AbortSignal.timeout(240_000),
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    try { json = JSON.parse(text); } catch { json = { error: { message: text.slice(0, 300) } }; }
    if (!res.ok) throw new ClaudeError(res.status, `Claude API ${res.status}: ${json?.error?.message ?? ""}`);
  }
  const u = json.usage ?? {};
  return {
    content: json.content ?? [], stopReason: json.stop_reason ?? "",
    usage: {
      input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0,
      webSearches: u.server_tool_use?.web_search_requests ?? 0,
    },
  };
}

export function cost(model: string, u: Usage) {
  const r = RATES[model] ?? FALLBACK;
  const prompt = u.input + u.cacheWrite + u.cacheRead;
  const [i, o] = r.long && prompt > r.long.over ? [r.long.input, r.long.output] : [r.input, r.output];
  return ((u.input + u.cacheWrite * CACHE_WRITE + u.cacheRead * r.cacheRead) * i + u.output * o) / 1e6 + (u.webSearches ?? 0) * WEB_SEARCH_USD;
}
