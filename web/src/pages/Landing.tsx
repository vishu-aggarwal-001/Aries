import { Link } from "react-router-dom";
import { useCatalog } from "../api.ts";
import { Logo, Sky } from "../ui.tsx";

// The public front page for people who aren't signed in. Plain claims only: what the product does, how
// control works, and the real prices from the server's plan list.

const CREW = [
  { id: "ceo", name: "Ada", title: "CEO", reportsTo: null },
  { id: "ops", name: "Otto", title: "Operations", reportsTo: "ceo" },
  { id: "sup", name: "June", title: "Support", reportsTo: "ceo" },
  { id: "mkt", name: "Max", title: "Marketing", reportsTo: "ceo" },
  { id: "mer", name: "Mira", title: "Merchandising", reportsTo: "ops" },
];

const STEPS = [
  ["Describe the goal", "\"Ship every order within a day and grow revenue 20%.\" Pick a starting crew for a store, studio, agency or anything else."],
  ["Connect your apps", "Shopify, WooCommerce, Stripe, Shippo, email, Zapier, any MCP server or REST API. Credentials are encrypted and never shown to agents."],
  ["Set the rules", "For each kind of action, choose Do it, Ask me, or Never, with dollar limits. Lookups are always allowed."],
  ["Make the big calls", "The crew works around the clock. Anything that needs you lands in your inbox, and you can fix an email's wording before it goes out."],
];

const RULES = [
  ["Message customers", "Ask me"], ["Buy shipping labels", "Do it, up to $10"], ["Refunds", "Ask me"], ["Change prices", "Never"],
];

export function Landing() {
  const cat = useCatalog();
  return (
    <div className="landing">
      <header className="row lp-top">
        <div className="brand grow"><Logo />Aries</div>
        <Link to="/login" className="btn ghost sm">Sign in</Link>
        <Link to="/signup" className="btn sm">Start free</Link>
      </header>

      <section className="lp-hero">
        <div className="sky-wrap"><Sky agents={CREW} live={["ops"]} waiting={["sup"]} /></div>
        <h1 className="lp-title">An AI crew that runs the shop while you sleep.</h1>
        <p className="lp-sub">Aries gives your business a team of AI agents (a CEO, operations, support, marketing) that ship orders, answer customers and update listings. They follow your rules, and anything risky waits for your OK.</p>
        <div className="row wrap lp-cta">
          <Link to="/signup" className="btn">Start a 14-day free trial</Link>
          <a href="#how" className="btn ghost">How it works</a>
        </div>
        <p className="tiny muted">No card needed for the trial.</p>
      </section>

      <section id="how" className="lp-section">
        <h2>How it works</h2>
        <div className="grid lp-steps">{STEPS.map(([t, d], i) => (
          <div key={t} className="card"><div className="lp-num">{i + 1}</div><b>{t}</b><p className="small muted">{d}</p></div>
        ))}</div>
      </section>

      <section className="lp-section lp-split">
        <div>
          <h2>You stay in charge</h2>
          <p className="muted">Every action that spends money, messages a customer or changes your store goes through your rules first, and every one is recorded in a ledger with its result. Invite your staff: they can work alongside the crew, but only you can change the rules or approve spending.</p>
        </div>
        <div className="card stack">{RULES.map(([a, m]) => (
          <div key={a} className="row small"><span className="grow">{a}</span><span className={"chip" + (m === "Never" ? "" : " on")}>{m}</span></div>
        ))}</div>
      </section>

      {cat?.plans && (
        <section className="lp-section">
          <h2>Pricing</h2>
          <p className="muted">Each plan includes a monthly AI allowance. The crew pauses when it's used up, so you're never surprised by a bill.</p>
          <div className="grid lp-plans">{cat.plans.map((p: any) => (
            <div key={p.key} className="card stack">
              <b>{p.label}</b>
              <div className="lp-price">{p.priceUsd ? <>${p.priceUsd.toLocaleString()}<span className="small muted"> / month</span></> : "Free"}</div>
              <div className="small muted">{p.blurb}</div>
              <ul className="small"><li>Up to {p.agents} agents</li><li>{p.businesses} business{p.businesses > 1 ? "es" : ""}</li></ul>
            </div>
          ))}</div>
        </section>
      )}

      <section className="lp-section lp-end card">
        <h2>Hire your first crew today.</h2>
        <Link to="/signup" className="btn">Start free</Link>
      </section>
      <footer className="tiny muted lp-foot">© {new Date().getFullYear()} Aries</footer>
    </div>
  );
}
