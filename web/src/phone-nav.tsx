// The nav on a phone: whose money over the six tabs, floating over the foot of the page. It folds into one pill as the page
// is read and opens again on the way back up (fold.ts says when); the bar along the top goes and comes with it.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { openAt, putAway, scrolled, tapped, type Fold } from "./fold.ts";
import { plural } from "./format.ts";
import { TABS, type Tab } from "./route.ts";

/** As in the stylesheet: up to this wide, it is a phone. */
const PHONE = "(max-width: 760px)";
export function usePhone(): boolean {
  const [phone, setPhone] = useState(() => matchMedia(PHONE).matches);
  useEffect(() => {
    const query = matchMedia(PHONE);
    const changed = () => setPhone(query.matches);
    changed();
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, []);
  return phone;
}

/** One drawing for each tab, over its name. */
function TabIcon({ tab }: { tab: Tab }) {
  const shape: Record<Tab, ReactNode> = {
    overview: <><rect x="3.5" y="3.5" width="7" height="7" rx="2" /><rect x="13.5" y="3.5" width="7" height="7" rx="2" /><rect x="3.5" y="13.5" width="7" height="7" rx="2" /><rect x="13.5" y="13.5" width="7" height="7" rx="2" /></>,
    spending: <><rect x="3" y="5.5" width="18" height="13" rx="2.5" /><path d="M3 10h18M7 14.5h3" /></>,
    budgets: <><path d="M4 17a8 8 0 1 1 16 0" /><path d="m12 17 3.5-5" /><path d="M4 20.5h16" /></>,
    investments: <><path d="M4 4v16h16" /><path d="m7.5 14.5 3.5-4 3 2.5 5-6" /></>,
    income: <><path d="M12 3.5V14m-4-4 4 4 4-4" /><path d="M4.5 15.5V18a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2.5" /></>,
    accounts: <><path d="M3.5 9.5 12 4l8.5 5.5Z" /><path d="M6 10v7m4-7v7m4-7v7m4-7v7M4 20h16" /></>,
  };
  return <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{shape[tab]}</svg>;
}
/** Two people for everyone's money, one for one person's. */
const WhoseIcon = ({ one }: { one: boolean }) => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {one ? <><circle cx="12" cy="8" r="3.8" /><path d="M4.5 20c.6-4 3.6-6 7.5-6s6.9 2 7.5 6" /></> : <><circle cx="9" cy="8.5" r="3.5" /><path d="M2.5 19.5c.5-3.6 3-5.5 6.5-5.5s6 1.9 6.5 5.5" /><path d="M15.5 5.3a3.5 3.5 0 0 1 0 6.4M18 14.6c2 .8 3.2 2.4 3.5 4.9" /></>}
  </svg>
);

/**
 * `toCheck` is how many things "Worth a second look" has: a count on Spending, and on another page's pill only a dot. `month`
 * is given when it is not the current one, since the bar that says so goes away. `toggle` chooses whose money; with nobody to
 * choose between there is none, and the pill says nothing of it either.
 */
export function PhoneNav({ tab, href, toCheck, toggle, viewing, month }: { tab: Tab; href: (tab: Tab) => string; toCheck: number; toggle: ReactNode; viewing: string | null; month: string | null }) {
  const full = useRef<HTMLDivElement>(null), pill = useRef<HTMLButtonElement>(null);
  const fold = useRef<Fold>(openAt(0));
  const [folded, setFolded] = useState(false);
  const turnTo = (next: Fold) => { fold.current = next; setFolded(next.folded); };

  useEffect(() => {
    fold.current = openAt(scrollY);
    const moved = () => turnTo(scrolled(fold.current, scrollY, document.documentElement.scrollHeight - innerHeight, !!full.current!.querySelector(":focus-visible")));
    addEventListener("scroll", moved, { passive: true });
    return () => removeEventListener("scroll", moved);
  }, []);

  // The bar along the top, and a message over the nav, go by the same word; it is on the root, where the theme's is.
  // How tall each half is depends on the size of the text, and the page leaves room for it at its foot.
  useLayoutEffect(() => {
    document.documentElement.dataset.nav = folded ? "folded" : "open";
    return () => { delete document.documentElement.dataset.nav; };
  }, [folded]);
  useLayoutEffect(() => {
    const root = document.documentElement.style;
    const measure = () => { root.setProperty("--dock", `${full.current!.offsetHeight}px`); root.setProperty("--pill", `${pill.current!.offsetHeight}px`); };
    const watch = new ResizeObserver(measure);
    measure();
    watch.observe(full.current!);
    watch.observe(pill.current!);
    return () => { watch.disconnect(); root.removeProperty("--dock"); root.removeProperty("--pill"); };
  }, []);

  // What was pressed goes as the other half comes, so the keyboard is taken across.
  const across = useRef(false);
  useLayoutEffect(() => {
    if (!across.current) return;
    across.current = false;
    (folded ? pill.current : full.current!.querySelector<HTMLElement>('[aria-current="page"]'))!.focus({ preventScroll: true });
  }, [folded]);
  const open = () => { across.current = true; turnTo(tapped(fold.current)); };
  const escape = (e: KeyboardEvent) => {
    const next = putAway(fold.current);
    if (e.key !== "Escape" || !next.folded) return;
    across.current = true;
    turnTo(next);
  };

  const things = `${plural(toCheck, "thing")} to check`;
  return (
    <nav className="dock" aria-label="Main">
      <div className="dock-full" ref={full} inert={folded} onKeyDown={escape}>
        {toggle}
        <div className="dock-tabs">
          {TABS.map((t) => (
            <a key={t.topic} href={href(t.topic)} aria-current={tab === t.topic ? "page" : undefined}>
              <span className="tab-icon"><TabIcon tab={t.topic} />{t.topic === "spending" && toCheck > 0 && <span className="tab-dot num" aria-hidden="true">{toCheck}</span>}</span>
              <span className="tab-label">{t.label}</span>
              {t.topic === "spending" && toCheck > 0 && <span className="sr">, {things}</span>}
            </a>
          ))}
        </div>
      </div>
      <div className="dock-folded" inert={!folded}>
        <button type="button" className="dock-pill" ref={pill} onClick={open}>
          <span className="dock-page">
            <span className="tab-icon"><TabIcon tab={tab} />{toCheck > 0 && (tab === "spending" ? <span className="tab-dot num" aria-hidden="true">{toCheck}</span> : <span className="tab-dot plain" aria-hidden="true" />)}</span>
            <b>{TABS.find((t) => t.topic === tab)!.label}{month && <span className="dock-month"> · {month}</span>}</b>
          </span>
          {toCheck > 0 && <span className="sr">, {things}{tab !== "spending" && " in Spending"}</span>}
          <span className="dock-end">
            {toggle && <span className={viewing ? "dock-whose" : "dock-whose all"}><span className="sr">. Showing </span><WhoseIcon one={viewing !== null} /><span>{viewing ?? "Together"}</span></span>}
            <span className="sr">. Open the tabs</span>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 15 6-6 6 6" /></svg>
          </span>
        </button>
      </div>
    </nav>
  );
}
