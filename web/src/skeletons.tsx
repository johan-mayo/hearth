// The shape of each page with nothing in it yet, so that nothing jumps when the figures arrive. None of it
// is read aloud: the page says that it is loading. It moves only for whoever has not asked for less motion.
import type { ReactNode } from "react";
import type { Topic } from "./route.ts";

const Lines = ({ n }: { n: number }) => <>{Array.from({ length: n }, (_, i) => <i key={i} />)}</>;
const Tile = ({ n = 3 }: { n?: number }) => <div className="panel skeleton"><Lines n={n} /></div>;
const Title = () => <div className="head skeleton title"><i /></div>;
const Stats = () => <div className="stats">{[1, 2, 3, 4].map((n) => <div key={n} className="skeleton"><Lines n={2} /></div>)}</div>;

/** The large tile with its story and its chart, what stands beside it, and a tile for each of the rest. */
const Home = ({ tiles }: { tiles: number }) => (
  <>
    <div className="home-top">
      <div className="home-hero"><div className="home-story skeleton"><Lines n={4} /></div><div className="home-chart skeleton"><i /><b /></div></div>
      <Tile />
    </div>
    <div className="home-tiles" data-tiles={tiles}>{Array.from({ length: tiles }, (_, n) => <Tile key={n} />)}</div>
  </>
);

const PAGES: Record<Topic, () => ReactNode> = {
  overview: () => <Home tiles={6} />,
  spending: () => <><Title /><Tile n={5} /><Tile n={5} /><Tile n={8} /></>,
  budgets: () => <><Title /><Stats /><div className="split"><Tile n={8} /><Tile /></div></>,
  "net-worth": () => <><Title /><Stats /><Tile n={6} /><div className="pair"><Tile /><Tile /></div></>,
  investments: () => <><Title /><Tile n={6} /><div className="pair"><Tile /><Tile /></div></>,
  income: () => <><Title /><Stats /><Tile n={5} /><div className="split"><Tile n={6} /><Tile /></div></>,
  accounts: () => <><Title /><div className="pair"><Tile /><Tile /><Tile /><Tile /></div></>,
  transactions: () => <><Title /><Tile n={10} /></>,
  setup: () => <><Title /><div className="pair"><Tile n={5} /><Tile n={5} /></div></>,
};

export const PageSkeleton = ({ topic }: { topic: Topic }) => <div className="page-loading" aria-hidden="true">{PAGES[topic]()}</div>;
/** Lines on their way, inside a tile that is already there. */
export const LinesSkeleton = ({ n = 8 }: { n?: number }) => <div className="skeleton lines" aria-hidden="true"><Lines n={n} /></div>;
