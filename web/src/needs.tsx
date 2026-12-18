// Settling something in one press, from "Needs you" or Spending's "Worth a second look", and going back on it.
// Both show the same thing afterwards: a line saying what was done, with Undo, in the panel the button was in. It stays
// until it is dismissed or the page moves on. Nothing is sent but by one of these buttons.
import { useEffect, useRef, useState } from "react";
import { Refused, send, type ChargeMark, type ConfirmRequest, type DepositsConfirmed, type DepositsUndone, type Overview, type UnusualCharge } from "./api.ts";
import { dayMonth, plural } from "./format.ts";
import { WarnIcon } from "./views.tsx";

export interface Said { text: string; bad?: true; undo?: () => void }
/** Where the keyboard goes next: to the message, or to a button by its id, which may not be there until the figures `since` then have been replaced. */
interface Next { id: string | null; since: Overview | null }

/** What went wrong, as a sentence. Nothing answering at all is a TypeError, whose own words mean nothing to anyone. */
export const sentence = (err: unknown) => (err instanceof TypeError ? "Hearth can't reach its local server. Try again once it is running." : (err as Error).message);

export const CONFIRM_ID = "confirm-deposits";
export const chargeButton = (id: number) => `charge-${id}-fine`;
const named = (c: UnusualCharge) => `${c.description} on ${dayMonth(c.posted_on)}`;

/** The requests a panel can make, the one that is under way (by the id of its button), and what came of the last. */
export function useSettling(d: Overview, reload: () => void, undoId = UNDO_ID) {
  const [said, setSaid] = useState<Said | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const next = useRef<Next | null>(null);
  const view = `${d.month} ${d.viewing ?? ""}`;
  // As they are now, and not as they were when a button that is still on show was drawn: an Undo outlives the figures it was made from.
  const live = useRef({ d, view });
  live.current = { d, view };
  const underWay = useRef(false);
  // Another month or person is another page, and what was said is not about it.
  useEffect(() => { setSaid(null); setBusy(null); next.current = null; }, [view]);
  useEffect(() => {
    const to = next.current;
    if (!to || to.since === d) return;
    next.current = null;
    ((to.id && document.getElementById(to.id)) || box.current)?.focus();
  });

  /** Sends one request. `then` says what came of it, and where the keyboard goes: to the message, unless it names a button. */
  const run = async <T,>(button: string, request: () => Promise<T>, then: (answer: T) => Said & { focus?: string }) => {
    // Two presses before the page has had time to say it is busy are one.
    if (underWay.current) return;
    underWay.current = true;
    const from = live.current.view;
    setBusy(button);
    try {
      const { focus, ...result } = then(await request());
      reload();
      if (live.current.view !== from) return;
      next.current = focus ? { id: focus, since: live.current.d } : { id: null, since: null };
      setSaid(result);
    } catch (err) {
      if (live.current.view !== from) return;
      // Refused because it has been settled already, here or in another tab: bring the page up to date as well as saying so.
      const settled = err instanceof Refused && err.status === 409;
      if (settled) reload();
      next.current = { id: settled ? null : button, since: null };
      setSaid((was) => ({ text: sentence(err), bad: true, undo: button === undoId && !settled ? was?.undo : undefined }));
    } finally {
      underWay.current = false;
      setBusy(null);
    }
  };
  /** Says what came of something a dialog has already sent, and brings the page up to date. */
  const tell = (result: Said) => {
    reload();
    next.current = { id: null, since: null };
    setSaid(result);
  };
  const needs = <T,>(body: unknown) => () => send<T>("POST", "api/needs", body);
  const owner = d.viewing ? { owner: d.viewing } : {};

  const undoDeposits = ({ receipt, confirmed }: DepositsConfirmed) => void run(UNDO_ID, needs<DepositsUndone>({ action: "undo_confirm_deposits", receipt }), ({ undone }) => {
    const kept = confirmed - undone;
    return {
      text: [undone > 0 && `Undone. ${plural(undone, "deposit needs", "deposits need")} an answer again.`, kept > 0 && `${kept === 1 ? "1 was" : `${kept} were`} left alone, because the answer has been changed since.`].filter(Boolean).join(" "),
      focus: undone > 0 ? CONFIRM_ID : undefined,
    };
  });
  const confirmDeposits = (request: ConfirmRequest) => void run(CONFIRM_ID, needs<DepositsConfirmed>(request), (answer) => ({
    text: answer.confirmed === 0 ? "Nothing to confirm: these have already been answered."
      : `Confirmed ${plural(answer.confirmed, "deposit")} as income.${answer.skipped ? ` ${plural(answer.skipped, "other", "others")} had already been answered.` : ""}`,
    undo: answer.confirmed > 0 ? () => undoDeposits(answer) : undefined,
  }));
  const flagAgain = (c: UnusualCharge, button: string) => void run(button, needs<ChargeMark>({ action: "unack_charge", transaction_id: c.transaction_id, ...owner }), () => ({ text: `Undone. ${named(c)} is flagged again.`, focus: chargeButton(c.transaction_id) }));
  const looksRight = (c: UnusualCharge) => void run(chargeButton(c.transaction_id), needs<ChargeMark>({ action: "ack_charge", transaction_id: c.transaction_id, ...owner }), () => ({ text: `${named(c)} is marked as fine.`, undo: () => flagAgain(c, UNDO_ID) }));

  return { said, busy, box, undoId, run, tell, confirmDeposits, looksRight, flagAgain, dismiss: () => { setSaid(null); document.getElementById("main")?.focus({ preventScroll: true }); } };
}
export type Settling = ReturnType<typeof useSettling>;
const UNDO_ID = "undo-settled";

/** What came of the last press, and the way back. Here from the start and empty, so that a message arriving in it is said aloud. */
export function SettledNote({ at }: { at: Settling }) {
  const { said, busy, box, undoId } = at;
  const note = said && (
    <div className={said.bad ? "notice warn settled" : "notice settled"} ref={box} tabIndex={-1}>
      {said.bad && <WarnIcon />}
      <span>{said.text}</span>
      <span className="stub-actions">
        {said.undo && <button type="button" id={undoId} className="btn small" disabled={busy !== null} onClick={said.undo}>{busy === undoId ? "Undoing…" : "Undo"}</button>}
        <button type="button" className="btn small quiet" onClick={at.dismiss}>Dismiss</button>
      </span>
    </div>
  );
  return <><div role="status">{!said?.bad && note}</div><div role="alert">{said?.bad && note}</div></>;
}
