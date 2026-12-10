import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { openDb, Repo, migrateRunEvents } from "./db.ts";
import { Connections } from "./connectors/index.ts";
import { Engine } from "./engine/engine.ts";
import { buildApp, health } from "./api.ts";

// In production a missing or weak secret would let anyone forge logins or decrypt stored credentials, so refuse to start.
const prod = process.env.NODE_ENV === "production";
const problems: string[] = [];
for (const k of ["JWT_SECRET", "SECRET_KEY"]) {
  const v = process.env[k] ?? "";
  if (!v || /change-me/i.test(v) || v.length < 32) problems.push(`${k} must be set to a random value of at least 32 characters (try: openssl rand -hex 32)`);
}
if (!process.env.ANTHROPIC_API_KEY) problems.push("ANTHROPIC_API_KEY is not set, so agents can't run");
if (prod && problems.some(p => !p.startsWith("ANTHROPIC"))) { for (const p of problems) console.error("✖ " + p); process.exit(1); }
for (const p of problems) console.warn("⚠ " + p + (prod ? "" : " (fine for local dev)"));

// ARIES_ROLE: "all" (default) serves the app and runs agents in one process. For many customers run
// one or more "web" processes (API + app, scale with traffic) and one or more "worker" processes (agents);
// leases in the database make sure no two workers run the same agent at once.
const role = (process.env.ARIES_ROLE ?? "all").toLowerCase();
if (!["all", "web", "worker"].includes(role)) { console.error(`✖ ARIES_ROLE must be all, web or worker (got "${role}")`); process.exit(1); }

const db = await openDb(process.env.DATABASE_URL ?? "./data");
const repo = new Repo(db);
const moved = await migrateRunEvents(repo);
if (moved) console.log(`Moved check-in logs of ${moved} business(es) into run_events`);
const conns = new Connections(repo);
const engine = new Engine(repo, conns);
const port = Number(process.env.PORT ?? 8787);
let server: ReturnType<typeof serve> | undefined;

if (role === "worker") {
  // Workers only answer health checks.
  server = serve({ fetch: async req => new URL(req.url).pathname === "/api/health" ? (async h => Response.json(h, { status: h.ok ? 200 : 503 }))(await health(db)) : new Response("worker", { status: 404 }), port });
} else {
  const app = buildApp({ repo, conns, engine, inlineRuns: role === "all" });
  // The web app (built into ../web/dist) is served from the same origin.
  const dist = resolve(process.env.WEB_DIST ?? new URL("../../web/dist", import.meta.url).pathname);
  if (existsSync(dist)) {
    const index = readFileSync(resolve(dist, "index.html"), "utf8");
    app.use("/*", serveStatic({ root: relative(process.cwd(), dist) || "." }));
    app.get("*", c => (c.req.path.startsWith("/api/") ? c.json({ error: "Not found" }, 404) : c.html(index)));
  }
  server = serve({ fetch: app.fetch, port });
}
if (role !== "web") engine.start();
console.log(`Aries (${role}) running on http://localhost:${port}`);

// Deploys send SIGTERM: stop taking new check-ins, let running ones finish, then exit cleanly.
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, async () => {
  if (stopping) return; stopping = true;
  console.log(`${sig}: finishing running check-ins…`);
  server?.close();
  const left = await engine.drain(Number(process.env.SHUTDOWN_GRACE_MS ?? 25_000));
  if (left) console.warn(`${left} check-in(s) still running; they'll be marked interrupted and retried.`);
  await db.close().catch(() => {});
  process.exit(0);
});
