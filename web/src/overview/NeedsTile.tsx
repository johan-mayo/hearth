import { useState } from "react";
import type { Need, Overview } from "../api.ts";
import { money, moneyAuto, plural } from "../format.ts";
import { CONFIRM_ID, SettledNote, useSettling, type Settling } from "../needs.tsx";
import { Empty, Panel } from "../views.tsx";

/** How many rows there are before the rest are asked for. */
const SHOWN = 4;

/**
 * What is waiting on a person. Each row says what its button does. All but one only go somewhere; confirming new deposits
 * saves the answers then and there, says so here, and can be undone from where it says it.
 */
export function NeedsTile({ d, onChanged }: { d: Overview; onChanged: () => void }) {
  const { needs } = d.home;
  const at = useSettling(d, onChanged);
  const [all, setAll] = useState(false);
  return (
    <Panel title="Needs you" className="needs" aside={needs.length > 0 && <b className="count">{plural(needs.length, "thing")}</b>}>
      <SettledNote at={at} />
      {needs.length === 0 && <Empty>{d.in_progress ? "Nothing is waiting for you." : "Nothing from this month is waiting for you."}</Empty>}
      <ol id="needs">{(all ? needs : needs.slice(0, SHOWN)).map((need) => <NeedRow key={need.id} need={need} d={d} at={at} />)}</ol>
      {needs.length > SHOWN && <p className="more"><button type="button" className="link" aria-expanded={all} aria-controls="needs" onClick={() => setAll(!all)}>{all ? "Show fewer" : `See all ${needs.length}`}</button></p>}
    </Panel>
  );
}

function NeedRow({ need, d, at }: { need: Need; d: Overview; at: Settling }) {
  const { write } = need;
  // The list itself is names only. For a charge, what makes it stand out is the figure beside its usual.
  const lines = need.kind === "unusual" ? d.home.unusual.map((u) => `${u.description} ${moneyAuto(u.amount_cents)} (usually ~${money(u.usual_cents)})`) : need.lines;
  return (
    <li className="need">
      <span className="need-count num" aria-hidden="true">{need.count}</span>
      <div>
        <h3 id={`need-${need.id}`}>{need.title}</h3>
        <ul>{lines.map((line, i) => <li key={i}>{line}</li>)}</ul>
        {write
          ? <button type="button" id={CONFIRM_ID} className="btn primary" disabled={at.busy !== null} aria-describedby={`need-${need.id}-does`} onClick={() => at.confirmDeposits(write)}>{at.busy === CONFIRM_ID ? "Confirming…" : need.button.label}</button>
          : <a className="btn primary" href={need.button.goes_to} aria-describedby={`need-${need.id}-does`}>{need.button.label}</a>}
        <p className="effect" id={`need-${need.id}-does`}>{need.button.effect}</p>
        {write && <p className="effect"><a className="link" href={need.button.goes_to}>{need.count === 1 ? "Answer it yourself" : "Answer one by one"}</a></p>}
        {need.id === "sync" && !!d.sync?.unlinked_accounts && <p className="effect"><a className="link" href={need.button.goes_to}>Forget an old feed account</a></p>}
      </div>
    </li>
  );
}
