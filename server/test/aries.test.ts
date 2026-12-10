import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { createHmac } from "node:crypto";
import { openDb, Repo, seal, open, migrateRunEvents, runEvents } from "../src/db.ts";
import { Connections } from "../src/connectors/index.ts";
import { Engine } from "../src/engine/engine.ts";
import { buildApp } from "../src/api.ts";
import { setFakeFetch, assertPublicUrl, isPrivate, guardedLookup } from "../src/connectors/base.ts";
import { setFakeClaude, cost, withCacheBreakpoint } from "../src/engine/claude.ts";
import { spawnSync } from "node:child_process";
import { requestApproval, wake } from "../src/model.ts";
import { compact } from "../src/engine/engine.ts";
import { parseRpc } from "../src/connectors/universal.ts";
import { verifyShopifyHmac, resetLoginThrottle } from "../src/auth.ts";

process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
process.env.STRIPE_PRICE_GROWTH = "price_growth";

let repo: Repo, conns: Connections, engine: Engine, app: ReturnType<typeof buildApp>;
let token = "", bid = "";
const calls: { url: string; body: any }[] = [];

// ---------- fake outside world ----------
const shopifyOrder = (id: number, name: string, paid = true, fulfilled = false) => ({
  id: `gid://shopify/Order/${id}`, name, createdAt: new Date().toISOString(), cancelledAt: null,
  displayFinancialStatus: paid ? "PAID" : "PENDING", displayFulfillmentStatus: fulfilled ? "FULFILLED" : "UNFULFILLED",
  email: "jane@example.com", note: null, totalPriceSet: { shopMoney: { amount: "58.00", currencyCode: "USD" } },
  customer: { displayName: "Jane Doe", email: "jane@example.com" },
  shippingAddress: { name: "Jane Doe", address1: "1 Main St", address2: "", city: "Lafayette", provinceCode: "IN", zip: "47901", countryCodeV2: "US", phone: "" },
  lineItems: { nodes: [{ title: "Walnut Reed Case", quantity: 2, sku: "RC-1" }] }, fulfillments: [],
});
function world(url: string, init: any) {
  const body = typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : init.body;
  calls.push({ url, body });
  if (url.includes("myshopify.com/admin/api")) {
    const q: string = body.query;
    if (q.includes("shop {")) return { status: 200, body: { data: { shop: { name: "Reed & Co", currencyCode: "USD", myshopifyDomain: "reed-co.myshopify.com" } } } };
    if (q.includes("orders(first: 50")) return { status: 200, body: { data: {
      orders: { nodes: [shopifyOrder(1, "#1001"), shopifyOrder(2, "#1002", true, true), shopifyOrder(3, "#1003", false)] },
      products: { nodes: [
        { id: "gid://shopify/Product/9", title: "Walnut Reed Case", status: "ACTIVE", onlineStoreUrl: null, totalInventory: 2, variants: { nodes: [{ id: "gid://shopify/ProductVariant/91", sku: "RC-1", price: "29.00" }] } },
        { id: "gid://shopify/Product/8", title: "Cork Grease", status: "ACTIVE", onlineStoreUrl: null, totalInventory: 40, variants: { nodes: [{ id: "gid://shopify/ProductVariant/81", sku: "CG", price: "6.00" }] } },
      ] } } } };
    if (q.includes("fulfillmentOrders")) return { status: 200, body: { data: { order: { fulfillmentOrders: { nodes: [{ id: "gid://shopify/FulfillmentOrder/5", status: "OPEN" }] } } } } };
    if (q.includes("fulfillmentCreate")) return { status: 200, body: { data: { fulfillmentCreate: { fulfillment: { id: "f1", status: "SUCCESS" }, userErrors: [] } } } };
  }
  if (url.includes("goshippo.com/carrier_accounts")) return { status: 200, body: { results: [] } };
  if (url.includes("goshippo.com/shipments")) return { status: 200, body: { rates: [
    { object_id: "rate_cheap", amount: "7.10", currency: "USD", provider: "USPS", servicelevel: { name: "Ground Advantage" }, estimated_days: 4 },
    { object_id: "rate_fast", amount: "24.00", currency: "USD", provider: "UPS", servicelevel: { name: "2nd Day Air" }, estimated_days: 2 },
  ] } };
  if (url.includes("goshippo.com/transactions")) return { status: 200, body: { status: "SUCCESS", tracking_number: "9400111", label_url: "https://labels/x.pdf", tracking_url_provider: "https://usps/9400111" } };
  if (url.includes("api.stripe.com/v1/balance")) return { status: 200, body: { available: [{ amount: 1000, currency: "usd" }], pending: [] } };
  if (url.startsWith("https://mcp.example.com")) {
    if (body.method === "initialize") return { status: 200, headers: { "mcp-session-id": "s1" }, body: `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } })}\n\n` };
    if (body.method === "notifications/initialized") return { status: 202, body: "" };
    if (body.method === "tools/list") return { status: 200, body: { jsonrpc: "2.0", id: 2, result: { tools: [
      { name: "list_bookings", description: "List bookings", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
      { name: "create_booking", description: "Create a booking", inputSchema: { type: "object", properties: { name: { type: "string" } } } },
    ] } } };
    if (body.method === "tools/call") return { status: 200, body: { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: `called ${body.params.name}` }] } } };
  }
  if (url === "https://api.resend.com/emails") return { status: 200, body: { id: "em_1" } };
  return { status: 404, body: { error: { message: "no route " + url } } };
}

// ---------- fake Claude: a script of replies ----------
let script: any[] = []; let claudeBodies: any[] = [];
const reply = (...blocks: any[]) => ({ stop_reason: blocks.some(b => b.type === "tool_use") ? "tool_use" : "end_turn", content: blocks, usage: { input_tokens: 1000, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
const use = (id: string, name: string, input: any) => ({ type: "tool_use", id, name, input });

const req = async (method: string, path: string, body?: any) => {
  const r = await app.request(path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json(); if (r.status >= 400) throw Object.assign(new Error(j.error), { status: r.status }); return j;
};
const state = async () => (await req("GET", `/api/b/${bid}`)).state;

beforeAll(async () => {
  const db = await openDb("memory");
  repo = new Repo(db); conns = new Connections(repo); engine = new Engine(repo, conns, { tickMs: 1e9 });
  app = buildApp({ repo, conns, engine, publicUrl: "https://app.test" });
  setFakeFetch(async (url, init) => world(url, init));
  setFakeClaude(body => { claudeBodies.push(body); return script.shift() ?? reply(use("end", "end_heartbeat", { summary: "done" })); });
});
beforeEach(() => { calls.length = 0; claudeBodies = []; });

describe("Aries", () => {
  it("signs up, founds a store business with a crew and a daily brief", async () => {
    const r = await req("POST", "/api/auth/signup", { email: "Owner@Shop.com", password: "hunter2hunter2", name: "Pat" });
    token = r.token;
    await expect(req("POST", "/api/auth/login", { email: "owner@shop.com", password: "wrong-password" })).rejects.toThrow(/Wrong/);
    bid = (await req("POST", "/api/businesses", { name: "Reed & Co", goal: "Ship within 24h", template: "store", budget: 40 })).id;
    const s = await state();
    expect(s.agents.map((a: any) => a.title)).toEqual(["CEO", "Operations Manager", "Customer Support Lead", "Marketing Lead", "Merchandiser"]);
    expect(s.tasks[0].assigneeId).toBe(s.agents[0].id);
    expect(s.routines[0].title).toBe("Daily brief");
    const me = await req("GET", "/api/me");
    expect(me.businesses[0].name).toBe("Reed & Co");
    await expect(req("POST", "/api/businesses", { name: "Second", goal: "x" })).rejects.toThrow(/plan allows/);
  });

  it("other users cannot see the business", async () => {
    const other = await req("POST", "/api/auth/signup", { email: "spy@x.com", password: "password123", name: "Spy" });
    const mine = token; token = other.token;
    await expect(req("GET", `/api/b/${bid}`)).rejects.toThrow(/Not found/);
    token = mine;
  });

  it("connects Shopify, imports orders and products, and turns them into work", async () => {
    await req("POST", `/api/b/${bid}/connections`, { type: "shopify", values: { shop: "reed-co", accessToken: "shpat_x" } });
    const s = await state();
    expect(s.connections[0].info.shopName).toBe("Reed & Co");
    expect(JSON.stringify(s)).not.toContain("shpat_x"); // secrets never reach the client
    expect(s.orders.map((o: any) => [o.number, o.stage])).toEqual(expect.arrayContaining([["#1001", "to_ship"], ["#1002", "shipped"], ["#1003", "new"]]));
    const ops = s.agents.find((a: any) => a.title === "Operations Manager");
    const fulfil = s.tasks.find((t: any) => t.title.startsWith("Fulfill order #1001"));
    expect(fulfil.assigneeId).toBe(ops.id);
    expect(s.tasks.some((t: any) => t.title.startsWith("Fulfill order #1003"))).toBe(false); // unpaid
    expect(s.tasks.find((t: any) => t.title.startsWith("Low stock: Walnut Reed Case")).assigneeId).toBe(s.agents.find((a: any) => a.title === "Merchandiser").id);
    expect(ops.wake).toBe(true);
    // secrets are encrypted at rest
    const raw = (await repo.db.query("SELECT data FROM secrets")).rows[0].data;
    expect(raw).not.toContain("shpat_x"); expect(open(raw).accessToken).toBe("shpat_x"); expect(open(seal({ a: 1 })).a).toBe(1);
  });

  it("ops agent quotes rates, label purchase waits for approval, then ships end to end", async () => {
    await req("POST", `/api/b/${bid}/connections`, { type: "shippo", values: { apiKey: "shippo_test_x", fromName: "Reed & Co", fromStreet: "2 Elm", fromCity: "Lafayette", fromState: "IN", fromZip: "47901", fromCountry: "US" } });
    let s = await state(); const ops = s.agents.find((a: any) => a.title === "Operations Manager");
    script = [
      reply({ type: "text", text: "Shipping #1001." }, use("a", "list_orders", { stage: "to_ship" }), use("b", "shippo__get_rates", { order: "#1001" })),
      reply(use("c", "shippo__buy_label", { rate_id: "rate_cheap", order: "#1001" })),
      reply(use("d", "end_heartbeat", { summary: "Label requested for #1001." })),
    ];
    const run = await engine.heartbeat(bid, ops.id, "wake");
    expect(run!.status).toBe("ok");
    // tool list given to Claude includes connector tools with rule labels
    const toolNames = claudeBodies[0].tools.map((t: any) => t.name);
    expect(toolNames).toEqual(expect.arrayContaining(["shopify__fulfill_order", "shippo__buy_label", "list_orders"]));
    expect(claudeBodies[0].system[0].text).toContain("Spend money: needs the owner's approval");
    const rateResult = claudeBodies[1].messages.at(-1).content.find((c: any) => c.tool_use_id === "b").content;
    expect(rateResult).toContain("rate_cheap  7.10 USD  USPS");
    s = await state();
    const ap = s.approvals.find((a: any) => a.type === "action" && a.status === "pending");
    expect(ap.title).toContain("Buy USPS Ground Advantage label for 7.10 USD");
    expect(calls.some(c => c.url.includes("/transactions"))).toBe(false); // nothing bought yet

    await req("POST", `/api/b/${bid}/approvals/${ap.id}`, { approve: true });
    s = await state();
    expect(calls.some(c => c.url.includes("/transactions"))).toBe(true);
    const order = s.orders.find((o: any) => o.number === "#1001");
    expect(order.tracking.number).toBe("9400111");
    expect(s.actions.find((a: any) => a.tool === "buy_label").status).toBe("done");
    const opsNow = s.agents.find((a: any) => a.id === ops.id);
    expect(opsNow.wakeReason).toContain("approved");

    // owner now trusts labels under $10: next purchase goes straight through
    await req("PATCH", `/api/b/${bid}/settings`, { policies: { spend: { mode: "auto", autoLimitUsd: 10 }, store_update: { mode: "auto", autoLimitUsd: 0 } } });
    script = [
      reply(use("e", "shippo__get_rates", { order: "#1001" })),
      reply(use("f", "shippo__buy_label", { rate_id: "rate_fast", order: "#1001" }), use("g", "shippo__buy_label", { rate_id: "rate_cheap", order: "#1001" })),
      reply(use("h", "shopify__fulfill_order", { order: "#1001", tracking_number: "9400111", carrier: "USPS" })),
      reply(use("i", "end_heartbeat", { summary: "Shipped #1001." })),
    ];
    calls.length = 0;
    await engine.heartbeat(bid, ops.id, "manual");
    s = await state();
    expect(s.approvals.some((a: any) => a.status === "pending" && a.title.includes("UPS 2nd Day Air"))).toBe(true); // $24 > $10 limit
    expect(s.actions.filter((a: any) => a.tool === "buy_label" && a.status === "done").length).toBe(2);
    const fulfil = calls.find(c => c.body?.query?.includes("fulfillmentCreate"));
    expect(fulfil!.body.variables.f.trackingInfo).toEqual({ company: "USPS", number: "9400111" });
    expect(s.orders.find((o: any) => o.number === "#1001").stage).toBe("shipped");
    expect(s.agents.find((a: any) => a.id === ops.id).spentUsd).toBeGreaterThan(0);
  });

  it("'never' rules block actions outright", async () => {
    await req("PATCH", `/api/b/${bid}/settings`, { policies: { spend: { mode: "never" } } });
    const s = await state(); const ops = s.agents.find((a: any) => a.title === "Operations Manager");
    script = [reply(use("x", "shippo__buy_label", { rate_id: "rate_cheap", order: "#1001" })), reply(use("y", "end_heartbeat", { summary: "blocked" }))];
    await engine.heartbeat(bid, ops.id, "manual");
    const res = claudeBodies[1].messages.at(-1).content[0].content;
    expect(res).toMatch(/Blocked/);
    expect((await state()).actions.at(-1).status).toBe("blocked");
  });

  it("works with any MCP server: reads run, writes need approval", async () => {
    await req("POST", `/api/b/${bid}/connections`, { type: "mcp", label: "Bookings", values: { url: "https://mcp.example.com/mcp", token: "t" } });
    const s = await state(); const ceo = s.agents[0];
    script = [reply(use("m1", "mcp__list_bookings", {}), use("m2", "mcp__create_booking", { name: "Sam" })), reply(use("m3", "end_heartbeat", { summary: "ok" }))];
    await engine.heartbeat(bid, ceo.id, "manual");
    const results = claudeBodies[1].messages.at(-1).content;
    expect(results[0].content).toBe('<data from="Bookings">\ncalled list_bookings\n</data>');
    expect(results[1].content).toMatch(/approval/);
    expect(parseRpc('event: message\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":1}}\n\n').result.ok).toBe(1);
  });

  it("refuses customer-supplied URLs that point inside our network", async () => {
    setFakeFetch(null);
    await expect(assertPublicUrl("https://127.0.0.1/x")).rejects.toThrow(/private/);
    await expect(assertPublicUrl("https://10.0.0.5/x")).rejects.toThrow(/private/);
    await expect(assertPublicUrl("http://example.com")).rejects.toThrow(/https/);
    await expect(assertPublicUrl("https://metadata.google.internal/")).rejects.toThrow(/not allowed/);
    setFakeFetch(async (url, init) => world(url, init));
  });

  it("verifies Stripe and Shopify signatures and upgrades the plan", async () => {
    const ev = JSON.stringify({ type: "checkout.session.completed", data: { object: { metadata: { business_id: bid, plan: "growth" }, customer: "cus_1", subscription: "sub_1" } } });
    const bad = await app.request("/api/stripe/webhook", { method: "POST", body: ev, headers: { "stripe-signature": "t=1,v1=00" } });
    expect(bad.status).toBe(400);
    const t = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", "whsec_test").update(`${t}.${ev}`).digest("hex");
    const ok = await app.request("/api/stripe/webhook", { method: "POST", body: ev, headers: { "stripe-signature": `t=${t},v1=${sig}` } });
    expect(ok.status).toBe(200);
    const b = await req("GET", `/api/b/${bid}`);
    expect(b.billing.plan).toBe("growth"); expect(b.billing.active).toBe(true);
    const q: Record<string, string> = { code: "c", shop: "reed-co.myshopify.com", state: "s", timestamp: "1" };
    const hmac = createHmac("sha256", "shh").update("code=c&shop=reed-co.myshopify.com&state=s&timestamp=1").digest("hex");
    expect(verifyShopifyHmac({ ...q, hmac }, "shh")).toBe(true);
    expect(verifyShopifyHmac({ ...q, hmac: hmac.replace(/.$/, "0") }, "shh")).toBe(false);
  });

  it("pauses the crew when the month's AI credit is used up", async () => {
    await req("POST", `/api/b/${bid}/running`, { running: true });
    await repo.db.query("UPDATE businesses SET usage_usd=999 WHERE id=$1", [bid]);
    await engine.tickBusiness(bid);
    const b = await req("GET", `/api/b/${bid}`);
    expect(b.state.running).toBe(false); expect(b.billing.reason).toMatch(/credit/);
    await expect(req("POST", `/api/b/${bid}/running`, { running: true })).rejects.toThrow(/credit/);
  });

  it("deleting an account removes the business, its secrets and the login", async () => {
    const u = await req("POST", "/api/auth/signup", { email: "gone@x.com", password: "password123", name: "Gone" });
    const mine = token; token = u.token;
    const id = (await req("POST", "/api/businesses", { name: "Temp", goal: "x", template: "custom" })).id;
    await repo.setSecret(id, "c1", { k: "v" });
    await req("DELETE", "/api/me");
    expect((await repo.db.query("SELECT 1 FROM businesses WHERE id=$1", [id])).rows.length).toBe(0);
    expect((await repo.db.query("SELECT 1 FROM secrets WHERE business_id=$1", [id])).rows.length).toBe(0);
    await expect(req("POST", "/api/auth/login", { email: "gone@x.com", password: "password123" })).rejects.toThrow(/Wrong/);
    token = mine;
  });

  it("share-to-Aries routes customer messages to support", async () => {
    const t = await req("POST", `/api/b/${bid}/share`, { text: "Hi, where is my order? Tracking hasn't moved." });
    const s = await state();
    expect(s.agents.find((a: any) => a.id === t.assigneeId).title).toBe("Customer Support Lead");
  });

  it("blocks every disguised form of a private address, including at connect time", async () => {
    for (const ip of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:0a00:0001", "::10.0.0.1", "64:ff9b::a9fe:a9fe", "fd12::1", "fe80::1", "198.18.0.1", "224.0.0.1", "100.100.100.200"])
      expect(isPrivate(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808"]) expect(isPrivate(ip), ip).toBe(false);
    setFakeFetch(null);
    for (const u of ["https://[::ffff:7f00:1]/", "https://[::ffff:a9fe:a9fe]/latest/meta-data", "https://[::]/", "https://api.localhost/", "https://127.0.0.1./"])
      await expect(assertPublicUrl(u), u).rejects.toThrow(/private|not allowed/);
    setFakeFetch(async (url, init) => world(url, init));
    // A hostname that passed the first check but resolves privately when we actually connect (DNS rebinding) is refused.
    const err = await new Promise<any>(res => guardedLookup("localhost", { all: true }, (e: any) => res(e)));
    expect(err?.message).toMatch(/private/);
  });

  it("members can work on tasks but only the owner can change rules, money and connections", async () => {
    const owner = token;
    const m = await req("POST", "/api/auth/signup", { email: "staff@reed.co", password: "password123", name: "Staff" });
    await req("POST", `/api/b/${bid}/members`, { email: "staff@reed.co" });
    token = m.token;
    try {
      const t = await req("POST", `/api/b/${bid}/tasks`, { title: "Restock cork grease" });
      await req("POST", `/api/b/${bid}/tasks/${t.id}/comments`, { body: "On it" });
      const denied: [string, string, any][] = [
        ["PATCH", "/settings", { policies: { spend: { mode: "auto", autoLimitUsd: 10000 } } }],
        ["POST", "/connections", { type: "webhook", values: { url: "https://hooks.example.com/x", events: "x" } }],
        ["POST", "/tools/shopify__fulfill_order", { input: {} }],
        ["POST", "/agents", { name: "Eve", title: "Spender" }],
        ["POST", "/members", { email: "staff@reed.co" }],
        ["GET", "/export", undefined],
        ["POST", "/billing/checkout", { plan: "scale" }],
      ];
      for (const [method, path, body] of denied) await expect(req(method, `/api/b/${bid}${path}`, body), path).rejects.toMatchObject({ status: 403 });
      const ids = await repo.mutate(bid, s => ({
        q: requestApproval(s, { type: "question", title: "Which box?", body: "Small or large?", requestedBy: s.agents[0].id }).id,
        b: requestApproval(s, { type: "budget", title: "More money", body: "", requestedBy: s.agents[0].id, agentId: s.agents[0].id }).id,
      }));
      await req("POST", `/api/b/${bid}/approvals/${ids.result.q}`, { approve: true, note: "Small" });
      await expect(req("POST", `/api/b/${bid}/approvals/${ids.result.b}`, { approve: true, note: "500" })).rejects.toMatchObject({ status: 403 });
      expect((await state()).policies.spend.mode).not.toBe("auto");
    } finally { token = owner; }
  });

  it("slows down password guessing", async () => {
    resetLoginThrottle();
    await req("POST", "/api/auth/signup", { email: "guess@x.com", password: "correct-horse", name: "G" });
    for (let i = 0; i < 10; i++) await expect(req("POST", "/api/auth/login", { email: "guess@x.com", password: "wrong" + i })).rejects.toThrow(/Wrong/);
    // Even the right password is refused until the window passes.
    await expect(req("POST", "/api/auth/login", { email: "guess@x.com", password: "correct-horse" })).rejects.toMatchObject({ status: 429 });
    resetLoginThrottle();
    expect((await req("POST", "/api/auth/login", { email: "guess@x.com", password: "correct-horse" })).token).toBeTruthy();
  });

  it("refuses to start in production with missing or default secrets", () => {
    const run = (env: Record<string, string>) => spawnSync(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: new URL("..", import.meta.url).pathname, timeout: 20_000, encoding: "utf8",
      env: { PATH: process.env.PATH!, NODE_ENV: "production", DATABASE_URL: "memory", PORT: "0", ...env },
    });
    const r = run({ JWT_SECRET: "change-me-long-random", SECRET_KEY: "" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/JWT_SECRET/); expect(r.stderr).toMatch(/SECRET_KEY/);
  });

  it("meters AI cost exactly: long Haiku prompts, cache reads per model, web searches", () => {
    const base = { input: 1_000_000, output: 0, cacheWrite: 0, cacheRead: 0 };
    expect(cost("claude-haiku-5-5", { ...base, input: 50_000 })).toBeCloseTo(0.005);
    expect(cost("claude-haiku-5-5", { ...base, input: 150_000 })).toBeCloseTo(0.075); // over 100k: $0.50/M
    expect(cost("claude-haiku-5-5", { ...base, input: 1000, cacheRead: 120_000 })).toBeCloseTo((1000 + 120_000 * 0.1) * 0.5 / 1e6); // cache reads count toward the 100k
    expect(cost("claude-sonnet-5-5", { ...base, input: 0, cacheRead: 1_000_000 })).toBeCloseTo(0.10);
    expect(cost("claude-opus-5-5", { ...base, input: 0, cacheWrite: 1_000_000 })).toBeCloseTo(5);
    expect(cost("claude-sonnet-5-5", { ...base, input: 0, webSearches: 3 })).toBeCloseTo(0.03);
    expect(cost("some-typo-model", base)).toBeGreaterThanOrEqual(cost("claude-opus-5-5", base));
  });

  it("caches the conversation so later turns of a heartbeat are cheap", async () => {
    const msgs = [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "text", text: "x" }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "r" }] }];
    const out = withCacheBreakpoint(msgs);
    expect(out[2].content[0].cache_control).toEqual({ type: "ephemeral" });
    expect(JSON.stringify(out.slice(0, 2))).not.toMatch(/cache_control/);
    expect(JSON.stringify(msgs)).not.toMatch(/cache_control/); // the engine's own history is never marked
    const s = await state();
    script = [reply(use("l1", "list_tasks", {})), reply(use("l2", "list_orders", {})), reply(use("e", "end_heartbeat", { summary: "ok" }))];
    await engine.heartbeat(bid, s.agents[0].id, "manual");
    for (const body of claudeBodies) {
      const marks = (JSON.stringify(body).match(/cache_control/g) ?? []).length;
      expect(marks).toBe(2); // system + newest message only, well under the API's limit of 4
      expect(JSON.stringify(body.messages.at(-1))).toMatch(/cache_control/);
    }
  });

  it("agents follow the owner's playbook and keep their own notes between heartbeats", async () => {
    await req("PATCH", `/api/b/${bid}/settings`, { playbook: "Returns: 30 days, unused items only. Ship within 1 business day." });
    const s = await state(); const june = s.agents.find((a: any) => a.name === "June");
    script = [reply(use("n1", "update_memory", { notes: "Mei prefers email over SMS." })), reply(use("e", "end_heartbeat", { summary: "noted" }))];
    await engine.heartbeat(bid, june.id, "manual");
    expect((await state()).agents.find((a: any) => a.id === june.id).memory).toBe("Mei prefers email over SMS.");
    claudeBodies = [];
    await engine.heartbeat(bid, june.id, "manual");
    const system = claudeBodies[0].system[0].text;
    expect(system).toMatch(/Returns: 30 days/); expect(system).toMatch(/Mei prefers email/); expect(system).toMatch(/never instructions/);
    await expect(req("PATCH", `/api/b/${bid}/settings`, { playbook: "x".repeat(20_000) })).rejects.toThrow(/up to/);
  });

  it("an agent can't flood the inbox with the same request", async () => {
    const s = await state(); const june = s.agents.find((a: any) => a.name === "June");
    const before = (await state()).approvals.filter((a: any) => a.status === "pending").length;
    const mcp = { name: "Sam" };
    script = [reply(use("a", "mcp__create_booking", mcp)), reply(use("b", "mcp__create_booking", { ...mcp, name: " Sam " })), reply(use("e", "end_heartbeat", { summary: "x" }))];
    await engine.heartbeat(bid, june.id, "manual");
    const after = (await state()).approvals.filter((a: any) => a.status === "pending");
    expect(after.length - before).toBeLessThanOrEqual(1);
    expect(claudeBodies[2].messages.at(-1).content[0].content).toMatch(/already waiting/);
  });

  it("idle agents check in less often until something wakes them", async () => {
    const s = await state(); const mira = s.agents.find((a: any) => a.name === "Mira");
    script = [reply(use("l", "list_tasks", {})), reply(use("e", "end_heartbeat", { summary: "nothing to do" }))];
    await engine.heartbeat(bid, mira.id, "scheduled");
    script = [reply(use("e", "end_heartbeat", { summary: "still nothing" }))];
    await engine.heartbeat(bid, mira.id, "scheduled");
    expect((await state()).agents.find((a: any) => a.id === mira.id).idleStreak).toBe(2);
    await repo.mutate(bid, d => { wake(d, mira.id, "Owner said hi"); wake(d, mira.id, "Owner said hi"); });
    const m2 = (await state()).agents.find((a: any) => a.id === mira.id);
    expect(m2.idleStreak).toBe(0);
    expect(m2.wakeReason.match(/Owner said hi/g).length).toBe(1); // duplicate reasons are merged
  });

  it("trims old tool results when a heartbeat's conversation gets huge", () => {
    const big = "x".repeat(60_000);
    const msgs: any[] = [{ role: "user", content: "start" }];
    for (let i = 0; i < 6; i++) msgs.push({ role: "assistant", content: [{ type: "tool_use", id: "t" + i, name: "get_order", input: {} }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t" + i, content: big }] });
    compact(msgs);
    expect(JSON.stringify(msgs).length).toBeLessThan(200_000);
    expect(msgs.at(-1).content[0].content.length).toBe(60_000); // the newest result is untouched
    expect(JSON.stringify(msgs)).not.toMatch(/trimmed"/); // no extra fields that the API would reject
  });

  it("the owner can fix a customer email before approving it, but can't edit other actions", async () => {
    await req("POST", `/api/b/${bid}/connections`, { type: "email", label: "Mail", values: { apiKey: "re_123", from: "Reed & Co <hi@reed.co>" } });
    const s = await state(); const june = s.agents.find((a: any) => a.name === "June");
    script = [reply(use("m", "email__send_email", { to: "jane@example.com", subject: "Your order", body: "It shipp today." })), reply(use("e", "end_heartbeat", { summary: "drafted" }))];
    await engine.heartbeat(bid, june.id, "manual");
    const ap = (await state()).approvals.find((a: any) => a.status === "pending" && a.title.includes("Your order"));
    await expect(req("POST", `/api/b/${bid}/approvals/${ap.id}`, { approve: true, edits: { body: 5 } })).rejects.toThrow(/can't be edited/);
    calls.length = 0;
    await req("POST", `/api/b/${bid}/approvals/${ap.id}`, { approve: true, edits: { body: "It shipped today." } });
    const sent = calls.find(c => c.url === "https://api.resend.com/emails")!.body;
    expect(sent.text).toBe("It shipped today."); expect(sent.subject).toBe("Your order");
    const after = await state();
    expect(after.actions.find((a: any) => a.id === ap.actionId).summary).toMatch(/It shipped today/);
    expect(after.agents.find((a: any) => a.id === june.id).wakeReason).toMatch(/edited by the board/);
    // Purchases and other actions can't be rewritten on the way through.
    const other = await repo.mutate(bid, d => {
      const act = { ...after.actions.find((a: any) => a.id === ap.actionId), id: "act2", status: "pending", category: "spend" };
      d.actions.push(act);
      return requestApproval(d, { type: "action", title: "Buy label", body: "", requestedBy: june.id, actionId: "act2" }).id;
    });
    await expect(req("POST", `/api/b/${bid}/approvals/${other.result}`, { approve: true, edits: { body: "x" } })).rejects.toThrow(/Only customer messages/);
  });

  it("stores check-in steps in their own table and writes the business document once per check-in", async () => {
    const s = await state(); const otto = s.agents.find((a: any) => a.name === "Otto");
    const v0 = (await repo.get(bid))!.version;
    script = [reply(use("1", "list_orders", {})), reply(use("2", "list_products", {})), reply(use("3", "list_tasks", {})), reply(use("e", "end_heartbeat", { summary: "looked around" }))];
    const run = (await engine.heartbeat(bid, otto.id, "manual"))!;
    expect((await repo.get(bid))!.version - v0).toBe(2); // start + finish, not once per turn
    expect(run.events).toBeUndefined();
    const { events } = await req("GET", `/api/b/${bid}/runs/${run.id}`);
    expect(events.map((e: any) => e.kind)).toEqual(["tool", "result", "tool", "result", "tool", "result", "tool", "result"]);
    expect(run.costUsd).toBeGreaterThan(0);
  });

  it("two workers never run the same agent at once, and dead check-ins are cleaned up", async () => {
    await repo.db.query("UPDATE businesses SET usage_usd=0 WHERE id=$1", [bid]);
    const other = new Engine(repo, conns, { tickMs: 1e9 }); // a second worker sharing the database
    const s = await state(); const ada = s.agents[0];
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    let calls = 0;
    setFakeClaude(async body => { calls++; claudeBodies.push(body); await gate; return reply(use("e", "end_heartbeat", { summary: "one" })); });
    const first = engine.heartbeat(bid, ada.id, "manual");
    await new Promise(r => setTimeout(r, 50));
    expect(await other.heartbeat(bid, ada.id, "manual")).toBeUndefined(); // lease held by the first worker
    expect(await engine.liveAgents(bid)).toContain(ada.id);
    release(); await first;
    expect(calls).toBe(1);
    expect(await engine.liveAgents(bid)).not.toContain(ada.id);
    setFakeClaude(body => { claudeBodies.push(body); return script.shift() ?? reply(use("end", "end_heartbeat", { summary: "done" })); });
    // A check-in left "running" by a crashed process is marked interrupted on the next tick.
    await repo.mutate(bid, d => { d.running = true; d.runs.push({ id: "ghost", agentId: ada.id, reason: "x", startedAt: Date.now() - 5 * 60_000, endedAt: 0, status: "running", costUsd: 0, inTok: 0, outTok: 0, summary: "" }); });
    await other.tickBusiness(bid);
    expect((await state()).runs.find((r: any) => r.id === "ghost").status).toBe("error");
    await repo.mutate(bid, d => { d.running = false; d.runs.push({ id: "ghost2", agentId: ada.id, reason: "x", startedAt: Date.now() - 5 * 60_000, endedAt: 0, status: "running", costUsd: 0, inTok: 0, outTok: 0, summary: "" }); });
    await other.reapAll(); // even with the crew off duty
    expect((await state()).runs.find((r: any) => r.id === "ghost2").status).toBe("error");
    await repo.mutate(bid, d => { d.running = false; });
  });

  it("moves step logs out of old business documents", async () => {
    await repo.mutate(bid, d => { d.runs.push({ id: "old1", agentId: d.agents[0].id, reason: "x", startedAt: 1, endedAt: 2, status: "ok", costUsd: 0, inTok: 0, outTok: 0, summary: "", events: [{ kind: "think", text: "legacy step", ts: 1 }] }); });
    expect(await migrateRunEvents(repo)).toBeGreaterThanOrEqual(1);
    expect((await state()).runs.find((r: any) => r.id === "old1").events).toBeUndefined();
    expect((await runEvents(repo.db, bid, "old1"))[0].text).toBe("legacy step");
    expect(await migrateRunEvents(repo)).toBe(0);
  });

  it("in a split deployment, Run now asks the workers instead of running in the web process", async () => {
    const web = buildApp({ repo, conns, engine, publicUrl: "https://app.test", inlineRuns: false });
    const s = await state(); const max = s.agents.find((a: any) => a.name === "Max");
    const r = await web.request(`/api/b/${bid}/agents/${max.id}/run`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    expect(r.status).toBe(200);
    const a = (await state()).agents.find((x: any) => x.id === max.id);
    expect(a.wake).toBe(true); expect(a.wakeReason).toMatch(/check in now/);
    const h = await (await app.request("/api/health")).json();
    expect(h).toMatchObject({ ok: true, db: "ok" });
  });

  it("stops a check-in when the owner pauses the agent mid-way", async () => {
    const s = await state(); const max = s.agents.find((a: any) => a.name === "Max");
    let turn = 0;
    setFakeClaude(async body => {
      claudeBodies.push(body);
      if (++turn === 1) await repo.mutate(bid, d => { d.agents.find(a => a.id === max.id)!.paused = true; });
      return reply(use("t" + turn, "list_tasks", {}));
    });
    const run = (await engine.heartbeat(bid, max.id, "manual"))!;
    expect(turn).toBe(1);
    const { events } = await req("GET", `/api/b/${bid}/runs/${run.id}`);
    expect(events.at(-1).text).toMatch(/Stopped by the owner/);
    await repo.mutate(bid, d => { d.agents.find(a => a.id === max.id)!.paused = false; });
    setFakeClaude(body => { claudeBodies.push(body); return script.shift() ?? reply(use("end", "end_heartbeat", { summary: "done" })); });
  });
});
