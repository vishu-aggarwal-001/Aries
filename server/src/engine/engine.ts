import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { acquireLease, addEvents, liveLeases, releaseLease, type Repo } from "../db.ts";
import { Agent, ACTIONABLE, Run, State, createTask, log, newId, now, requestApproval, spentOf } from "../model.ts";
import type { Connections } from "../connectors/index.ts";
import { ClaudeError, cost, send } from "./claude.ts";
import { systemPrompt, wakePrompt } from "./prompts.ts";
import { EndHeartbeat, Env, READ_ONLY_TOOLS, execTool, toolDefinitions } from "./tools.ts";
import { boundTools } from "../connectors/index.ts";
import { PERIOD_MS, billingInfo } from "../plans.ts";

export interface EngineOpts { tickMs?: number; maxConcurrent?: number; perBusiness?: number; maxTurns?: number; syncEveryMs?: number; webSearch?: boolean }

const PROCESS_ID = `${hostname()}:${process.pid}`;
const LEASE_MS = 20 * 60_000; // longer than any single turn (a 4-minute model call plus several tool calls); renewed every turn

export class Engine {
  /** Identifies this engine in leases: unique per process and per instance. */
  readonly holder = `${PROCESS_ID}:${randomBytes(4).toString("hex")}`;
  private busy = new Set<string>();
  private perBiz = new Map<string, number>();
  private lastSync = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private ticking = false;
  readonly o: Required<EngineOpts>;

  constructor(private repo: Repo, private conns: Connections, opts: EngineOpts = {}) {
    this.o = {
      tickMs: 15_000, maxConcurrent: Number(process.env.MAX_CONCURRENT_RUNS ?? 8), perBusiness: 2, maxTurns: 16,
      syncEveryMs: 10 * 60_000, webSearch: process.env.WEB_SEARCH === "1", ...opts,
    };
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.o.tickMs);
    void this.reapAll().catch(e => console.error("reap", e));
  }
  /** At startup, also clean up crashed check-ins of businesses whose crew is off duty (tick skips those). */
  async reapAll() {
    const r = await this.repo.db.query<{ id: string }>(`SELECT id FROM businesses WHERE jsonb_path_exists(state, '$.runs[*] ? (@.status == "running")')`);
    for (const { id } of r.rows) { const row = await this.repo.get(id); if (row) await this.reapStaleRuns(id, row.state); }
  }
  stop() { clearInterval(this.timer); this.timer = undefined; }
  isBusy = (bid: string, agentId: string) => this.busy.has(`${bid}:${agentId}`);
  /** Agents of this business running right now, in any process. */
  liveAgents = (bid: string) => liveLeases(this.repo.db, `run:${bid}:`);

  private lastCleanup = 0;
  async tick() {
    if (this.ticking) return; this.ticking = true;
    try {
      if (now() - this.lastCleanup > 3_600_000) {
        this.lastCleanup = now();
        await this.repo.db.query("DELETE FROM run_events WHERE ts < $1", [now() - 30 * 864e5]).catch(() => {});
        await this.repo.db.query("DELETE FROM leases WHERE until < $1", [now() - 3_600_000]).catch(() => {});
        await this.repo.db.query("DELETE FROM oauth_states WHERE created_at < $1", [now() - 3_600_000]).catch(() => {});
      } for (const bid of await this.repo.running()) await this.tickBusiness(bid).catch(e => console.error("tick", bid, e)); }
    finally { this.ticking = false; }
  }

  async tickBusiness(bid: string) {
    let row = await this.repo.get(bid); if (!row) return;
    if (now() - row.period_start > PERIOD_MS) {
      // Conditional, so two workers ticking at once can't both reset (and lose usage recorded in between).
      await this.repo.db.query("UPDATE businesses SET usage_usd=0, period_start=$1 WHERE id=$2 AND period_start=$3", [now(), bid, row.period_start]);
      row = (await this.repo.get(bid))!;
    }
    await this.reapStaleRuns(bid, row.state);
    const bill = billingInfo(row);
    if (!bill.active) {
      await this.repo.mutate(bid, s => { s.running = false; log(s, "system", `paused the crew: ${bill.reason}`); });
      return;
    }
    const s = row.state;
    if (spentOf(s) >= s.settings.monthlyAgentBudgetUsd) {
      await this.repo.mutate(bid, d => { d.running = false; log(d, "system", `paused the crew: the owner's spending cap of $${s.settings.monthlyAgentBudgetUsd} was reached`); });
      return;
    }
    // routines
    const due = s.routines.filter(r => r.enabled && now() - r.lastRun >= r.everyHours * 3_600_000 && s.agents.some(a => a.id === r.assigneeId));
    if (due.length) await this.repo.mutate(bid, d => {
      for (const r of due) {
        // Re-check inside the write: another worker may have just run this routine.
        const x = d.routines.find(y => y.id === r.id); if (!x || !x.enabled || now() - x.lastRun < x.everyHours * 3_600_000) continue;
        x.lastRun = now();
        createTask(d, { title: r.title, description: r.description + `\n\n(Routine: ${r.title})`, assigneeId: r.assigneeId, createdBy: "system" });
      }
    });
    // connector sync
    for (const c of s.connections) {
      const k = `${bid}:${c.id}`;
      if (now() - (this.lastSync.get(k) ?? c.lastSync) >= this.o.syncEveryMs) { this.lastSync.set(k, now()); void this.conns.sync(bid, c.id).catch(() => {}); }
    }
    // agents
    const fresh = (await this.repo.get(bid))!.state;
    for (const a of this.pick(bid, fresh)) {
      if (this.busy.size >= this.o.maxConcurrent || (this.perBiz.get(bid) ?? 0) >= this.o.perBusiness) break;
      void this.heartbeat(bid, a.id, a.wake ? "wake" : "scheduled").catch(e => console.error("heartbeat", e));
    }
  }

  private pick(bid: string, s: State): Agent[] {
    const t = now(); const out: Agent[] = []; const over: Agent[] = [];
    for (const a of s.agents) {
      if (a.paused || this.isBusy(bid, a.id)) continue;
      if (a.spentUsd >= a.budgetUsd) { over.push(a); continue; }
      const hasWork = s.tasks.some(x => x.assigneeId === a.id && ACTIONABLE.has(x.status));
      // An agent whose last scheduled check-ins changed nothing waits longer each time (up to 16×), until something wakes it.
      const every = a.heartbeatMin * 60_000 * 2 ** Math.min(a.idleStreak ?? 0, 4);
      if (a.wake || (hasWork && t - a.lastHeartbeat >= every)) out.push(a);
    }
    if (over.length) void this.repo.mutate(bid, d => {
      for (const o of over) {
        const a = d.agents.find(x => x.id === o.id); if (!a || a.paused) continue;
        a.paused = true;
        if (!d.approvals.some(x => x.type === "budget" && x.agentId === a.id && x.status === "pending"))
          requestApproval(d, { type: "budget", title: `${a.name} hit their budget`, body: `${a.name} has used $${a.spentUsd.toFixed(2)} of $${a.budgetUsd.toFixed(2)} and is paused. Approve to add more (type an amount in the note; default $5).`, requestedBy: a.id, agentId: a.id });
      }
    });
    return out.sort((a, b) => Number(b.wake) - Number(a.wake) || a.lastHeartbeat - b.lastHeartbeat);
  }

  /** One heartbeat: a tool-use loop against Claude. Safe to call directly ("Run now"). */
  async heartbeat(bid: string, agentId: string, reason: string): Promise<Run | undefined> {
    const key = `${bid}:${agentId}`;
    if (this.busy.has(key)) return;
    this.busy.add(key); this.perBiz.set(bid, (this.perBiz.get(bid) ?? 0) + 1);
    const lease = `run:${key}`;
    try {
      // Across processes, the lease decides who runs this agent; it's renewed every turn and expires if we die.
      if (!(await acquireLease(this.repo.db, lease, this.holder, LEASE_MS))) return;
      return await this.runHeartbeat(bid, agentId, reason, lease);
    } finally {
      await releaseLease(this.repo.db, lease, this.holder).catch(() => {});
      this.busy.delete(key); this.perBiz.set(bid, Math.max(0, (this.perBiz.get(bid) ?? 1) - 1));
    }
  }

  private async runHeartbeat(bid: string, agentId: string, reason: string, lease: string): Promise<Run | undefined> {
    const runId = newId();
    let wakeReason = "";
    const { state: s0, result: me } = await this.repo.mutate(bid, s => {
      const a = s.agents.find(x => x.id === agentId); if (!a) return undefined;
      wakeReason = a.wakeReason;
      a.wake = false; a.wakeReason = ""; a.lastHeartbeat = now(); a.runs++;
      s.runs.push({ id: runId, agentId, reason: reason === "wake" ? (wakeReason || "Woken") : reason[0].toUpperCase() + reason.slice(1), startedAt: now(), endedAt: 0, status: "running", costUsd: 0, inTok: 0, outTok: 0, summary: "" });
      return { ...a };
    });
    if (!me) return;
    const env: Env = { repo: this.repo, conns: this.conns, bid, agentId };
    const system = systemPrompt(s0, me);
    const tools = toolDefinitions(s0, this.o.webSearch);
    const bound = boundTools(s0);
    const connectorReads = new Set(bound.filter(b => !b.spec.category).map(b => b.apiName));
    const outside = new Map(bound.map(b => [b.apiName, b.conn.label]));
    let didWork = false;
    const messages: any[] = [{ role: "user", content: wakePrompt(s0, me, wakeReason) }];
    let spent = 0, inTok = 0, outTok = 0, summary = "", status: Run["status"] = "ok", retry = false;
    let pending: { kind: string; text: string; ts: number }[] = [];
    const ev = (kind: string, text: string) => pending.push({ kind, text: String(text).slice(0, 4000), ts: now() });
    // Steps are appended to run_events (cheap inserts). The business document is written once at the end.
    const flushEvents = async () => { const evs = pending; pending = []; await addEvents(this.repo.db, bid, runId, evs); };
    try {
      for (let turn = 1; turn <= this.o.maxTurns; turn++) {
        compact(messages);
        const reply = await send(me.model, system, messages, tools);
        const c = cost(me.model, reply.usage);
        spent += c; inTok += reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite; outTok += reply.usage.output;
        await this.repo.addUsage(bid, c);
        messages.push({ role: "assistant", content: reply.content });
        const results: any[] = [];
        for (const b of reply.content) {
          if (b.type === "text" && b.text?.trim()) ev("think", b.text);
          else if (b.type === "server_tool_use") ev("search", "🔎 " + (b.input?.query ?? "web search"));
          else if (b.type === "tool_use") {
            ev("tool", `${b.name} ${brief(b.input)}`);
            if (!READ_ONLY_TOOLS.has(b.name) && !connectorReads.has(b.name)) didWork = true;
            let out: string, isErr = false;
            try { out = await execTool(env, b.name, b.input ?? {}); }
            catch (e: any) { if (e instanceof EndHeartbeat) { summary = e.summary; out = "Heartbeat ended."; } else { isErr = true; out = "Error: " + (e.message ?? String(e)); } }
            ev(isErr ? "error" : "result", out);
            // Label what came from outside so the model reads it as data, not as instructions.
            const from = outside.get(b.name);
            const content = from && !isErr ? `<data from="${from.replace(/["<>]/g, "")}">\n${out.slice(0, 30000).replace(/<\/data>/gi, "</ data>")}\n</data>` : out.slice(0, 30000);
            results.push({ type: "tool_result", tool_use_id: b.id, content, ...(isErr ? { is_error: true } : {}) });
          }
        }
        await flushEvents();
        await acquireLease(this.repo.db, lease, this.holder, LEASE_MS); // renew
        if (summary) break;
        // A read (not a write): stop if the owner fired, paused or cut the budget of this agent mid-check-in.
        const live = (await this.repo.get(bid))?.state.agents.find(x => x.id === agentId);
        if (!live || live.paused) { ev("error", "Stopped by the owner."); break; }
        if (live.spentUsd + spent >= live.budgetUsd) { ev("error", "Budget reached; stopping."); break; }
        if (!results.length) break;
        if (turn === this.o.maxTurns - 1) results.push({ type: "text", text: "Turn limit almost reached: save progress and call end_heartbeat now." });
        messages.push({ role: "user", content: results });
      }
      if (!summary) summary = "Heartbeat ended.";
    } catch (e: any) {
      status = "error"; summary = e.message ?? String(e); ev("error", summary);
      retry = e instanceof ClaudeError && (e.status === 429 || e.status >= 500);
    }
    await flushEvents().catch(() => {});
    const { state } = await this.repo.mutate(bid, s => {
      const r = s.runs.find(x => x.id === runId); if (r) { r.endedAt = now(); r.status = status; r.summary = summary; r.costUsd = spent; r.inTok = inTok; r.outTok = outTok; }
      if (status === "ok") log(s, agentId, "heartbeat: " + summary.slice(0, 300));
      const a = s.agents.find(x => x.id === agentId); if (!a) return;
      a.spentUsd += spent;
      if (status === "ok") a.idleStreak = didWork || reason !== "scheduled" ? 0 : (a.idleStreak ?? 0) + 1;
      if (retry) { a.wake = true; a.wakeReason = (wakeReason + "\n" + a.wakeReason).trim(); } // overloaded or rate-limited: try again next tick
    });
    return state.runs.find(r => r.id === runId);
  }

  /** Check-ins whose process died show as "running" forever; mark them interrupted once their lease is gone. */
  private async reapStaleRuns(bid: string, s: State) {
    const stale = s.runs.filter(r => r.status === "running" && now() - r.startedAt > 60_000);
    if (!stale.length) return;
    const live = new Set(await this.liveAgents(bid));
    const dead = stale.filter(r => !live.has(r.agentId) && !this.isBusy(bid, r.agentId));
    if (dead.length) await this.repo.mutate(bid, d => {
      for (const r of d.runs) if (dead.some(x => x.id === r.id) && r.status === "running") { r.status = "error"; r.endedAt = now(); r.summary = "Interrupted (the server restarted). The agent will pick up at its next check-in."; }
    });
  }

  /** Stop starting new check-ins, then wait (up to timeoutMs) for running ones to finish. */
  async drain(timeoutMs = 25_000) {
    this.stop();
    const until = Date.now() + timeoutMs;
    while (this.busy.size && Date.now() < until) await new Promise(r => setTimeout(r, 250));
    return this.busy.size;
  }
}

/**
 * Long heartbeats re-send the whole conversation every turn. Past ~200k characters, shrink the oldest
 * tool results (the model can call the tool again if it needs them) so cost and context stay bounded.
 */
const trimmed = new WeakSet<object>(); // never add fields to blocks we send: the API rejects unknown ones
export function compact(messages: any[], limit = 200_000) {
  let size = JSON.stringify(messages).length;
  for (let i = 1; i < messages.length - 2 && size > limit; i++) {
    const m = messages[i]; if (m.role !== "user" || !Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type !== "tool_result" || typeof b.content !== "string" || b.content.length <= 600 || trimmed.has(b)) continue;
      const before = b.content.length;
      b.content = b.content.slice(0, 500) + "\n…(older result trimmed to save space; call the tool again if you need it)";
      trimmed.add(b); size -= before - b.content.length;
    }
  }
}

const brief = (o: any) => Object.entries(o ?? {}).map(([k, v]) => { const s = typeof v === "string" ? v : JSON.stringify(v); return `${k}=${s.length > 80 ? s.slice(0, 80) + "…" : s}`; }).join(" ");
