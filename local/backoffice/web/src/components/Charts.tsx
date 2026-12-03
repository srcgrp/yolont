import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ZoneLevel } from "../api.js";

/** Observe an element's width so SVG charts render at crisp 1:1 CSS pixels without text distortion. */
function useContainerWidth(fallback = 640) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(fallback);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const next = Math.floor(el.getBoundingClientRect().width);
      if (next > 0) setWidth(next);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return { ref, width };
}

/** Monotone cubic Bezier path (Fritsch-Carlson) so score curves stay smooth and never overshoot 0..100. */
function monotonePath(pts: { x: number; y: number }[]): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M ${pts[0]!.x} ${pts[0]!.y}`;
  if (pts.length === 2) return `M ${pts[0]!.x} ${pts[0]!.y} L ${pts[1]!.x} ${pts[1]!.y}`;

  const n = pts.length;
  const dx: number[] = [];
  const dy: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    dx[i] = pts[i + 1]!.x - pts[i]!.x || 1;
    dy[i] = pts[i + 1]!.y - pts[i]!.y;
    m[i] = dy[i]! / dx[i]!;
  }
  const t: number[] = new Array(n).fill(0);
  t[0] = m[0]!;
  t[n - 1] = m[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    t[i] = m[i - 1]! * m[i]! <= 0 ? 0 : (m[i - 1]! + m[i]!) / 2;
  }
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) {
      t[i] = 0;
      t[i + 1] = 0;
    } else {
      const a = t[i]! / m[i]!;
      const b = t[i + 1]! / m[i]!;
      const s = Math.hypot(a, b);
      if (s > 3) {
        t[i] = (3 * a * m[i]!) / s;
        t[i + 1] = (3 * b * m[i]!) / s;
      }
    }
  }

  let d = `M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[i]!;
    const p1 = pts[i + 1]!;
    const h = dx[i]! / 3;
    const c1x = p0.x + h;
    const c1y = p0.y + t[i]! * h;
    const c2x = p1.x - h;
    const c2y = p1.y - t[i + 1]! * h;
    d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }
  return d;
}

// ---- 1. ScoreLineChart (replaces Recharts LineChart on AuthorDetailPage) ----

export interface ScorePoint {
  label: string;
  score: number;
  meta?: string;
}

export function ScoreLineChart({
  data,
  threshold = 80,
  projectedNext,
  height = 232,
}: {
  data: ScorePoint[];
  threshold?: number;
  projectedNext?: number | null;
  height?: number;
}) {
  const { ref, width } = useContainerWidth(640);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const gradId = useId();

  const pad = { top: 16, right: projectedNext != null ? 54 : 18, bottom: 30, left: 38 };
  const innerW = Math.max(120, width - pad.left - pad.right);
  const innerH = Math.max(80, height - pad.top - pad.bottom);

  const points = useMemo(() => {
    const count = data.length;
    return data.map((d, i) => ({
      ...d,
      x: pad.left + (count <= 1 ? innerW / 2 : (i / (count - 1)) * innerW),
      y: pad.top + innerH - (Math.max(0, Math.min(100, d.score)) / 100) * innerH,
    }));
  }, [data, innerW, innerH, pad.left, pad.top]);

  const linePath = useMemo(() => monotonePath(points), [points]);
  const areaPath = useMemo(() => {
    if (points.length < 2) return "";
    const base = pad.top + innerH;
    return `${linePath} L ${points[points.length - 1]!.x.toFixed(1)} ${base} L ${points[0]!.x.toFixed(1)} ${base} Z`;
  }, [linePath, points, pad.top, innerH]);

  // Thin X labels so they never overlap on narrow viewports or long histories.
  const maxLabels = Math.max(2, Math.floor(innerW / 58));
  const step = Math.max(1, Math.ceil(points.length / maxLabels));
  const yTicks = [0, 25, 50, 75, 100];
  const thresholdY = pad.top + innerH - (Math.max(0, Math.min(100, threshold)) / 100) * innerH;
  const active = hoverIdx != null ? points[hoverIdx] : null;
  const lastPt = points[points.length - 1];
  const projPt =
    projectedNext != null && lastPt
      ? {
          x: pad.left + innerW + 34,
          y: pad.top + innerH - (Math.max(0, Math.min(100, projectedNext)) / 100) * innerH,
        }
      : null;

  function handleMove(clientX: number) {
    if (!ref.current || points.length === 0) return;
    const rect = ref.current.getBoundingClientRect();
    const mx = clientX - rect.left;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < points.length; i++) {
      const dist = Math.abs(points[i]!.x - mx);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    setHoverIdx(best);
  }

  return (
    <div
      ref={ref}
      className="chart-wrap"
      style={{ height }}
      onMouseLeave={() => setHoverIdx(null)}
    >
      <svg
        width={width}
        height={height}
        role="img"
        aria-label={`Score history across ${data.length} reviews, latest ${data[data.length - 1]?.score ?? 0} out of 100`}
        onMouseMove={(e) => handleMove(e.clientX)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.24" />
            <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {yTicks.map((v) => {
          const y = pad.top + innerH - (v / 100) * innerH;
          return (
            <g key={v}>
              <line x1={pad.left} y1={y} x2={pad.left + innerW} y2={y} className="chart-grid" />
              <text x={pad.left - 8} y={y + 4} textAnchor="end" className="chart-axis-text">
                {v}
              </text>
            </g>
          );
        })}

        {threshold > 0 && threshold < 100 && (
          <g>
            <line
              x1={pad.left}
              y1={thresholdY}
              x2={pad.left + innerW}
              y2={thresholdY}
              className="chart-threshold"
            />
          </g>
        )}

        {areaPath && <path d={areaPath} fill={`url(#${gradId})`} />}
        {linePath && <path d={linePath} fill="none" stroke="var(--accent)" strokeWidth={2.2} strokeLinejoin="round" strokeLinecap="round" />}

        {projPt && lastPt && (
          <g>
            <line
              x1={lastPt.x}
              y1={lastPt.y}
              x2={projPt.x}
              y2={projPt.y}
              stroke="var(--text-muted)"
              strokeWidth={1.6}
              strokeDasharray="4 4"
            />
            <circle cx={projPt.x} cy={projPt.y} r={4} fill="var(--surface)" stroke="var(--text-secondary)" strokeWidth={2} />
            <text x={projPt.x} y={projPt.y - 8} textAnchor="middle" className="chart-axis-text">
              ~{projectedNext}
            </text>
          </g>
        )}

        {active && (
          <line x1={active.x} y1={pad.top} x2={active.x} y2={pad.top + innerH} className="chart-crosshair" />
        )}

        {points.map((pt, i) => {
          const isHover = i === hoverIdx;
          const dotColor = pt.score >= threshold ? "var(--green)" : pt.score >= threshold - 20 ? "var(--amber)" : "var(--red)";
          return (
            <g key={`${pt.label}-${i}`}>
              <circle
                cx={pt.x}
                cy={pt.y}
                r={isHover ? 5.5 : 3.2}
                fill={isHover ? dotColor : "var(--surface)"}
                stroke={isHover ? "var(--text)" : dotColor}
                strokeWidth={isHover ? 2 : 2}
                tabIndex={0}
                aria-label={`${pt.label}: ${pt.score}/100${pt.meta ? ` (${pt.meta})` : ""}`}
                onFocus={() => setHoverIdx(i)}
                onBlur={() => setHoverIdx(null)}
              />
              {(i % step === 0 || i === points.length - 1) && (
                <text x={pt.x} y={height - 8} textAnchor="middle" className="chart-axis-text">
                  {pt.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      {active && (
        <div
          className="chart-tooltip"
          style={{
            left: active.x > width * 0.65 ? Math.max(8, active.x - 156) : Math.max(8, Math.min(width - 156, active.x + 12)),
            top: Math.max(8, active.y - 36),
          }}
        >
          <div className="chart-tooltip-head">
            <span className="mono">{active.label}</span>
            <strong className="tabular">{active.score}/100</strong>
          </div>
          {active.meta && <div className="chart-tooltip-meta">{active.meta}</div>}
        </div>
      )}
    </div>
  );
}

// ---- 2. ScoreSparkline (inline micro-trend for AuthorsPage) ----

export function ScoreSparkline({ scores, width = 88, height = 24 }: { scores: number[]; width?: number; height?: number }) {
  if (scores.length === 0) return <span className="muted">—</span>;
  const pad = 3;
  const w = width - pad * 2;
  const h = height - pad * 2;
  const first = scores[0]!;
  const last = scores[scores.length - 1]!;
  const stroke = last - first >= 4 ? "var(--green)" : first - last >= 4 ? "var(--red)" : "var(--accent)";

  const pts = scores.map((s, i) => ({
    x: pad + (scores.length === 1 ? w / 2 : (i / (scores.length - 1)) * w),
    y: pad + h - (Math.max(0, Math.min(100, s)) / 100) * h,
  }));
  const d = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const end = pts[pts.length - 1]!;

  return (
    <svg width={width} height={height} className="sparkline" role="img" aria-label={`Recent scores: ${scores.join(", ")}`}>
      {pts.length > 1 && <path d={d} fill="none" stroke={stroke} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />}
      <circle cx={end.x} cy={end.y} r={2.6} fill={stroke} />
    </svg>
  );
}

// ---- 3. ZoneTreemap (squarified zero-dep SVG treemap replacing Recharts Treemap) ----

export interface TreemapItem {
  id: string;
  value: number;
  level: ZoneLevel;
  meta?: string;
}

interface RectNode extends TreemapItem {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Squarified treemap layout (Bruls, Huizing, van Wijk) keeping tile aspect ratios close to 1. */
function squarify(items: TreemapItem[], x: number, y: number, w: number, h: number): RectNode[] {
  const valid = [...items].filter((i) => i.value > 0).sort((a, b) => b.value - a.value);
  if (valid.length === 0 || w <= 0 || h <= 0) return [];
  const total = valid.reduce((s, i) => s + i.value, 0);
  const scale = (w * h) / total;
  const scaled = valid.map((item) => ({ item, area: item.value * scale }));

  const out: RectNode[] = [];
  let rx = x;
  let ry = y;
  let rw = w;
  let rh = h;
  let row: typeof scaled = [];

  const worst = (r: typeof scaled, side: number) => {
    if (r.length === 0 || side <= 0) return Infinity;
    const sum = r.reduce((s, n) => s + n.area, 0);
    const s2 = side * side;
    let maxRatio = 0;
    for (const n of r) {
      const ratio = Math.max((s2 * n.area) / (sum * sum), (sum * sum) / (s2 * n.area));
      if (ratio > maxRatio) maxRatio = ratio;
    }
    return maxRatio;
  };

  const commit = (r: typeof scaled) => {
    const sum = r.reduce((s, n) => s + n.area, 0);
    const horizontal = rw >= rh;
    if (horizontal) {
      const colW = rh > 0 ? sum / rh : 0;
      let cy = ry;
      for (const n of r) {
        const ch = colW > 0 ? n.area / colW : 0;
        out.push({ ...n.item, x: rx, y: cy, w: colW, h: ch });
        cy += ch;
      }
      rx += colW;
      rw = Math.max(0, rw - colW);
    } else {
      const rowH = rw > 0 ? sum / rw : 0;
      let cx = rx;
      for (const n of r) {
        const cw = rowH > 0 ? n.area / rowH : 0;
        out.push({ ...n.item, x: cx, y: ry, w: cw, h: rowH });
        cx += cw;
      }
      ry += rowH;
      rh = Math.max(0, rh - rowH);
    }
  };

  for (const node of scaled) {
    const side = Math.min(rw, rh);
    if (row.length === 0 || worst([...row, node], side) <= worst(row, side)) {
      row.push(node);
    } else {
      commit(row);
      row = [node];
    }
  }
  if (row.length > 0) commit(row);
  return out;
}

export function ZoneTreemap({
  items,
  height = 300,
  onSelect,
}: {
  items: TreemapItem[];
  height?: number;
  onSelect?: (id: string) => void;
}) {
  const { ref, width } = useContainerWidth(640);
  const [hovered, setHovered] = useState<RectNode | null>(null);

  const nodes = useMemo(() => squarify(items, 0, 0, width, height), [items, width, height]);
  const gap = 3;

  return (
    <div className="treemap-shell">
      <div ref={ref} className="chart-wrap" style={{ height }} onMouseLeave={() => setHovered(null)}>
        <svg width={width} height={height} role="img" aria-label={`Zone map across ${items.length} zones`}>
          {nodes.map((n) => {
            const tx = n.x + gap / 2;
            const ty = n.y + gap / 2;
            const tw = Math.max(0, n.w - gap);
            const th = Math.max(0, n.h - gap);
            const isHovered = hovered?.id === n.id;
            const maxChars = Math.max(3, Math.floor((tw - 18) / 7.5));
            const label = n.id.length > maxChars ? `${n.id.slice(0, maxChars - 1)}…` : n.id;

            return (
              <g
                key={n.id}
                className={`treemap-tile level-${n.level} ${isHovered ? "is-hovered" : ""} ${onSelect ? "is-clickable" : ""}`}
                onMouseEnter={() => setHovered(n)}
                onFocus={() => setHovered(n)}
                onBlur={() => setHovered(null)}
                onClick={onSelect ? () => onSelect(n.id) : undefined}
                onKeyDown={
                  onSelect
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onSelect(n.id);
                        }
                      }
                    : undefined
                }
                role={onSelect ? "button" : undefined}
                tabIndex={0}
                aria-label={`${n.id} (${n.level}): ${n.value} MR(s)${n.meta ? `, ${n.meta}` : ""}`}
              >
                <rect x={tx} y={ty} width={tw} height={th} rx={6} />
                {tw > 68 && th > 34 && (
                  <text x={tx + 10} y={ty + 21} className="treemap-label">
                    {label}
                  </text>
                )}
                {tw > 68 && th > 50 && (
                  <text x={tx + 10} y={ty + 38} className="treemap-count tabular">
                    {n.value} {n.value === 1 ? "MR" : "MRs"}
                  </text>
                )}
                {!(tw > 68 && th > 34) && tw > 30 && th > 24 && (
                  <text x={tx + tw / 2} y={ty + th / 2 + 4} textAnchor="middle" className="treemap-count tabular">
                    {n.value}
                  </text>
                )}
              </g>
            );
          })}
        </svg>

        {hovered && (
          <div
            className="chart-tooltip"
            style={{
              left: hovered.x + hovered.w / 2 > width * 0.62 ? Math.max(8, hovered.x - 170) : Math.max(8, Math.min(width - 190, hovered.x + 12)),
              top: Math.max(8, Math.min(height - 76, hovered.y + 12)),
            }}
          >
            <div className="chart-tooltip-head">
              <strong className="mono">{hovered.id}</strong>
              <span className={`badge badge-${hovered.level}`}>{hovered.level}</span>
            </div>
            <div className="chart-tooltip-meta tabular">
              {hovered.value} reviewed {hovered.value === 1 ? "MR" : "MRs"}
              {hovered.meta ? ` · ${hovered.meta}` : ""}
            </div>
          </div>
        )}
      </div>

      <div className="treemap-legend" aria-hidden="true">
        <span>
          <i className="legend-dot level-red" /> Red (high risk)
        </span>
        <span>
          <i className="legend-dot level-amber" /> Amber (shared)
        </span>
        <span>
          <i className="legend-dot level-green" /> Green (low risk)
        </span>
      </div>
    </div>
  );
}

// ---- 4. CategoryBars (horizontal category breakdown for ReviewDetailPage) ----

export function CategoryBars({ scores, threshold = 80 }: { scores: Record<string, number>; threshold?: number }) {
  const entries = Object.entries(scores);
  if (entries.length === 0) return null;

  return (
    <div className="cat-bars">
      {entries.map(([name, val]) => {
        const clamped = Math.max(0, Math.min(100, val));
        const tone = clamped >= threshold ? "green" : clamped >= Math.max(0, threshold - 20) ? "amber" : "red";
        return (
          <div key={name} className="cat-bar-item">
            <div className="cat-bar-head">
              <span className="cat-bar-name">{name.replace(/_/g, " ")}</span>
              <span className={`cat-bar-val tone-${tone} tabular`}>{val}</span>
            </div>
            <div className="cat-bar-track">
              <div className={`cat-bar-fill fill-${tone}`} style={{ width: `${clamped}%` }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ---- 5. WeightBar (stacked proportional bar for ProjectsPage ScoringTab) ----

export const WEIGHT_PALETTE = ["#5e8bff", "#fbbf24", "#34d399", "#f87171", "#a78bfa", "#38bdf8", "#fb923c"];

export function WeightBar({ weights, colors = WEIGHT_PALETTE }: { weights: Record<string, number>; colors?: string[] }) {
  const entries = Object.entries(weights);
  const total = entries.reduce((sum, [, v]) => sum + v, 0) || 1;

  return (
    <div className="weight-bar" role="img" aria-label={entries.map(([k, v]) => `${k}: ${v}%`).join(", ")}>
      {entries.map(([name, val], i) => {
        const pct = (val / total) * 100;
        if (pct <= 0) return null;
        return (
          <div
            key={name}
            className="weight-bar-seg"
            title={`${name}: ${val} (${Math.round(pct)}%)`}
            style={{ width: `${pct}%`, background: colors[i % colors.length] }}
          >
            {pct >= 11 ? <span>{name.replace(/_/g, " ")}</span> : null}
          </div>
        );
      })}
    </div>
  );
}
