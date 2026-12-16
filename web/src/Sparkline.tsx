import { moneyCompact } from "./format.ts";
import { plot, trend, useWidth, type Point } from "./charts.tsx";

/**
 * A small line of one figure over time, for a tile: the shape of it at a glance, with where it
 * began and where it ended written underneath. It says what it shows in a sentence and takes no
 * keyboard; the full chart, with every month, is LineChart.
 */
export function Sparkline({ points, name, height = 44 }: { points: Point[]; name: string; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  if (!points.length) return <div ref={ref} className="spark" />;
  const values = points.map((p) => p.value);
  // The line fills the height it has: it shows the shape of the change, not its size against zero.
  const { x, y } = plot(points.length, Math.min(...values), Math.max(...values), { left: 5, top: 5, width: Math.max(width - 10, 1), height: height - 10 });
  const last = points.length - 1;
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join("");
  const [from, to] = [points[0]!, points[last]!];
  return (
    <div ref={ref} className="spark">
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={trend(name, points)}>
          {last > 0 && <path d={`${line}L${x(last).toFixed(1)},${height}L${x(0).toFixed(1)},${height}Z`} className="area" />}
          {last > 0 && <path d={line} className="line" />}
          <circle cx={x(last)} cy={y(to.value)} r={3.5} className="dot" />
        </svg>
      )}
      {/* The sentence above has both ends in it, so these are for the eye only. */}
      <div className="spark-ends" aria-hidden="true">
        {last > 0 && <span>{from.label} <b className="num">{moneyCompact(from.value)}</b></span>}
        <span>{to.label} <b className="num">{moneyCompact(to.value)}</b></span>
      </div>
    </div>
  );
}
