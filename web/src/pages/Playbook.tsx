import { useState } from "react";
import { act } from "../api.ts";
import { OwnerOnly, isOwner, useBusy } from "../ui.tsx";

const MAX = 12_000;
const EXAMPLE = `Shipping: orders ship within 1 business day. USPS Ground Advantage unless the customer paid for faster.
Returns: 30 days, unused items only. We pay return shipping only if we made a mistake.
Discounts: never more than 15% without asking me. No discounts on custom orders.
Voice: warm, short, no exclamation marks. Sign emails "— the Reed & Co team".
Never promise delivery dates; give the carrier's estimate.`;

/** The owner's facts and policies. Every agent reads it at the start of every check-in. */
export function Playbook({ b }: { b: any }) {
  const saved = b.state.playbook ?? "";
  const [text, setText] = useState(saved); const [busy, run] = useBusy();
  const owner = isOwner(b); const dirty = text.trim() !== saved.trim();
  return (
    <div>
      <h1>Playbook</h1>
      <p className="muted">What every agent on your crew must know: your policies, promises and voice. They read it at the start of every check-in and follow it over their own guesses.</p>
      <OwnerOnly b={b} what="edit the playbook" />
      <div className="card stack" style={{ marginTop: 14 }}>
        <textarea className="input" style={{ minHeight: 320, fontFamily: "inherit", lineHeight: 1.5 }} value={text} readOnly={!owner}
          onChange={e => setText(e.target.value)} placeholder={EXAMPLE} aria-label="Playbook" maxLength={MAX} />
        <div className="row small">
          <span className={"grow " + (text.length > MAX * 0.9 ? "" : "muted")}>{text.length.toLocaleString()} / {MAX.toLocaleString()} characters</span>
          {owner && !saved.trim() && !text.trim() && <button className="btn ghost sm" onClick={() => setText(EXAMPLE)}>Start from an example</button>}
          {owner && <button className="btn" disabled={busy || !dirty} onClick={() => run(() => act(b.id, "PATCH", "/settings", { playbook: text }), "Playbook saved")}>{dirty || !saved.trim() ? "Save" : "Saved"}</button>}
        </div>
      </div>
      <p className="small muted" style={{ marginTop: 10 }}>Tip: write rules as plain facts. Keep secrets like passwords out; agents can quote the playbook to customers.</p>
    </div>
  );
}
