"use client";

/*
 * TraceWaterfall: a run's span tree (agents, sub-agents, model calls, tool calls) on a shared
 * time axis, one row per span, with a details panel for the picked span. Written for Agentrail;
 * Apache-2.0 like the rest of the repo.
 *
 * Rows follow the ARIA treegrid-like tree pattern with a roving focus: Up/Down move, Right opens
 * a folded span (or steps into it), Left folds it (or steps out), Enter or a click opens its
 * details. A running span's bar grows with the clock: `now` when given, otherwise the component
 * ticks from `startedAt` while anything still runs. The slowest finished model or tool call is
 * marked so the bottleneck is visible at a glance.
 */

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export type TraceSpanKind = "agent" | "subagent" | "llm" | "tool";

export type TraceSpanStatus = "running" | "done" | "failed";

export type TraceSpan = {
  id: string;
  name: string;
  kind: TraceSpanKind;
  status: TraceSpanStatus;
  /** Start, in ms from the start of the run */
  start: number;
  /** End, in ms from the start of the run; absent while running */
  end?: number;
  /** Muted words after the name: the model, the query, the target */
  detail?: string;
  /** Small mark; defaults to a swatch in the kind's color */
  icon?: ReactNode;
  /** Model of an LLM call or an agent, shown in the details */
  model?: string;
  tokensIn?: number;
  tokensOut?: number;
  /** Its own cost; children add to an agent's total */
  cost?: number;
  /** Short previews of what went in and came out */
  input?: string;
  output?: string;
  /** What went wrong, for a failed span */
  error?: string;
  children?: TraceSpan[];
};

export type TraceWaterfallProps = {
  root: TraceSpan;
  /** The clock, in ms from the start of the run */
  now?: number;
  /** Run start (epoch ms); without `now` the component keeps time from here while running */
  startedAt?: number;
  /** Controlled ids of folded spans */
  collapsed?: string[];
  defaultCollapsed?: string[];
  onCollapsedChange?: (collapsed: string[]) => void;
  /** Controlled id of the span whose details are open */
  openId?: string | null;
  defaultOpenId?: string | null;
  onOpenChange?: (id: string | null, span?: TraceSpan) => void;
  /** Mark the slowest finished LLM or tool call (default true) */
  markSlowest?: boolean;
  /** Shortest axis, in ms (default 10s) */
  minRange?: number;
  /** Formats costs; defaults to dollars */
  formatCost?: (amount: number) => string;
  title?: string;
  className?: string;
};

const dollars = (n: number) => `$${n === 0 ? "0" : n < 0.01 ? n.toFixed(4) : n < 1 ? n.toFixed(3) : n.toFixed(2)}`;

/**
 * "850ms", "4.2s", "37s", "2m 5s". Each branch rounds to the precision it shows before choosing the
 * unit, so 9.96s is "10s" and 119.6s is "2m 0s", never "10.0s" or "1m 60s".
 */
export function formatSpanDuration(d: number): string {
  if (Math.round(d) < 1000) return `${Math.round(d)}ms`;
  const tenths = Math.round(d / 100);
  if (tenths < 100) return `${(tenths / 10).toFixed(1)}s`;
  const s = Math.round(d / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

const tokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

type Row = { span: TraceSpan; depth: number; parent: string | null };

function walk(span: TraceSpan, fn: (s: TraceSpan) => void) {
  fn(span);
  for (const c of span.children ?? []) walk(c, fn);
}

function findSpan(span: TraceSpan, id: string): TraceSpan | null {
  if (span.id === id) return span;
  for (const c of span.children ?? []) {
    const hit = findSpan(c, id);
    if (hit) return hit;
  }
  return null;
}

function totals(span: TraceSpan): { cost: number; tin: number; tout: number } {
  let cost = 0;
  let tin = 0;
  let tout = 0;
  walk(span, (s) => {
    cost += s.cost ?? 0;
    tin += s.tokensIn ?? 0;
    tout += s.tokensOut ?? 0;
  });
  return { cost, tin, tout };
}

const KIND_LABEL: Record<TraceSpanKind, string> = { agent: "Agent", subagent: "Sub-agent", llm: "LLM call", tool: "Tool call" };

export function TraceWaterfall({
  root,
  now: nowProp,
  startedAt,
  collapsed: collapsedProp,
  defaultCollapsed = [],
  onCollapsedChange,
  openId: openProp,
  defaultOpenId = null,
  onOpenChange,
  markSlowest = true,
  minRange = 10_000,
  formatCost = dollars,
  title = "Trace",
  className,
}: TraceWaterfallProps) {
  const uid = useId();
  const treeRef = useRef<HTMLDivElement>(null);
  const [ownCollapsed, setOwnCollapsed] = useState(defaultCollapsed);
  const collapsed = collapsedProp ?? ownCollapsed;
  const [ownOpen, setOwnOpen] = useState<string | null>(defaultOpenId);
  const openId = openProp !== undefined ? openProp : ownOpen;
  const [focusId, setFocusId] = useState<string | null>(null);

  let anyRunning = false;
  let lastEnd = 0;
  walk(root, (s) => {
    if (s.status === "running") anyRunning = true;
    lastEnd = Math.max(lastEnd, s.end ?? s.start);
  });

  // Own clock: only without `now`, only while something runs and we know when the run started
  const [tick, setTick] = useState<number | null>(null);
  useEffect(() => {
    if (nowProp !== undefined || startedAt === undefined || !anyRunning) {
      setTick(null);
      return;
    }
    const update = () => setTick(Date.now() - startedAt);
    update();
    const t = setInterval(update, 500);
    return () => clearInterval(t);
  }, [nowProp, startedAt, anyRunning]);
  const now = nowProp ?? tick ?? lastEnd;
  const range = Math.max(minRange, now, lastEnd, 1);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const visit = (s: TraceSpan, depth: number, parent: string | null) => {
      out.push({ span: s, depth, parent });
      if (!collapsed.includes(s.id)) for (const c of s.children ?? []) visit(c, depth + 1, s.id);
    };
    visit(root, 0, null);
    return out;
  }, [root, collapsed]);

  const slowest = useMemo(() => {
    if (!markSlowest) return null;
    let best: TraceSpan | null = null;
    walk(root, (s) => {
      if ((s.kind === "llm" || s.kind === "tool") && s.status !== "running" && s.end !== undefined) {
        if (!best || s.end - s.start > (best.end as number) - best.start) best = s;
      }
    });
    return (best as TraceSpan | null)?.id ?? null;
  }, [root, markSlowest]);

  const sum = totals(root);
  const rootEnd = root.end ?? now;
  const status = root.status;

  const setCollapsed = (next: string[]) => {
    if (collapsedProp === undefined) setOwnCollapsed(next);
    onCollapsedChange?.(next);
  };
  const toggleFold = (id: string) => setCollapsed(collapsed.includes(id) ? collapsed.filter((x) => x !== id) : [...collapsed, id]);
  const setOpen = (span: TraceSpan | null) => {
    const id = span && span.id !== openId ? span.id : null;
    if (openProp === undefined) setOwnOpen(id);
    onOpenChange?.(id, id ? (span ?? undefined) : undefined);
  };

  const focusRow = (id: string) => {
    setFocusId(id);
    treeRef.current?.querySelector<HTMLElement>(`[data-span="${CSS.escape(id)}"]`)?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>, i: number) => {
    const { span, parent } = rows[i];
    const kids = span.children?.length ?? 0;
    const folded = collapsed.includes(span.id);
    switch (e.key) {
      case "ArrowDown":
        if (i < rows.length - 1) focusRow(rows[i + 1].span.id);
        break;
      case "ArrowUp":
        if (i > 0) focusRow(rows[i - 1].span.id);
        break;
      case "Home":
        focusRow(rows[0].span.id);
        break;
      case "End":
        focusRow(rows[rows.length - 1].span.id);
        break;
      case "ArrowRight":
        if (kids && folded) toggleFold(span.id);
        else if (kids && i < rows.length - 1) focusRow(rows[i + 1].span.id);
        break;
      case "ArrowLeft":
        if (kids && !folded) toggleFold(span.id);
        else if (parent) focusRow(parent);
        break;
      case "Enter":
      case " ":
        setOpen(span);
        break;
      case "Escape":
        if (openId) setOpen(null);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const tabStop = focusId && rows.some((r) => r.span.id === focusId) ? focusId : rows[0]?.span.id;
  const axis = Array.from({ length: 5 }, (_, i) => (range * i) / 4);
  const open = openId ? findSpan(root, openId) : null;

  return (
    <>
      <style href="ar-trace-waterfall" precedence="default">
        {css}
      </style>
      <section className={["ar-trw", className].filter(Boolean).join(" ")} aria-labelledby={`${uid}-t`}>
        <header className="ar-trw__head">
          <h3 id={`${uid}-t`} className="ar-trw__title">
            {title}
          </h3>
          <span className="ar-trw__state" data-status={status}>
            {status === "running" ? "Live" : status === "failed" ? "Failed" : "Done"}
          </span>
          <dl className="ar-trw__sum">
            <div>
              <dt>Duration</dt>
              <dd>{formatSpanDuration(Math.max(0, rootEnd - root.start))}</dd>
            </div>
            {sum.tin + sum.tout > 0 && (
              <div>
                <dt>Tokens</dt>
                <dd>
                  {tokens(sum.tin)} in · {tokens(sum.tout)} out
                </dd>
              </div>
            )}
            {sum.cost > 0 && (
              <div>
                <dt>Cost</dt>
                <dd>{formatCost(sum.cost)}</dd>
              </div>
            )}
          </dl>
        </header>
        <div className="ar-trw__axis" aria-hidden="true">
          <span />
          <span className="ar-trw__ticks">
            {axis.map((t, i) => (
              <span key={t} style={{ left: `${(i / 4) * 100}%` }}>
                {formatSpanDuration(t)}
              </span>
            ))}
          </span>
        </div>
        <div ref={treeRef} className="ar-trw__tree" role="tree" aria-label={title}>
          {rows.map(({ span, depth }, i) => {
            const kids = span.children?.length ?? 0;
            const folded = collapsed.includes(span.id);
            const end = span.end ?? now;
            const left = (Math.max(0, span.start) / range) * 100;
            const width = Math.max(0.4, ((Math.max(span.start, end) - span.start) / range) * 100);
            const isSlow = slowest === span.id;
            return (
              <div
                key={span.id}
                className="ar-trw__row"
                role="treeitem"
                aria-level={depth + 1}
                aria-expanded={kids ? !folded : undefined}
                aria-selected={openId === span.id}
                data-span={span.id}
                data-kind={span.kind}
                data-status={span.status}
                tabIndex={span.id === tabStop ? 0 : -1}
                onFocus={() => setFocusId(span.id)}
                onClick={() => setOpen(span)}
                onKeyDown={(e) => onKey(e, i)}
              >
                <span className="ar-trw__label" style={{ paddingLeft: depth * 14 }}>
                  {kids > 0 ? (
                    <span
                      className="ar-trw__fold"
                      data-folded={folded ? "" : undefined}
                      aria-hidden="true"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFold(span.id);
                      }}
                    >
                      ▸
                    </span>
                  ) : (
                    <span className="ar-trw__fold" data-leaf="" aria-hidden="true" />
                  )}
                  <span className="ar-trw__icon" aria-hidden="true">
                    {span.icon ?? <span className="ar-trw__swatch" />}
                  </span>
                  <span className="ar-trw__name">{span.name}</span>
                  {span.detail && <span className="ar-trw__detail">{span.detail}</span>}
                  {span.status === "failed" && <span className="ar-trw__flag" data-bad="">failed</span>}
                  {isSlow && <span className="ar-trw__flag">slowest</span>}
                </span>
                <span className="ar-trw__lane">
                  <span className="ar-trw__bar" style={{ left: `${left}%`, width: `${Math.min(100 - left, width)}%` }} />
                  <span className="ar-trw__dur" style={{ left: `${Math.min(92, left + width)}%` }}>
                    {formatSpanDuration(Math.max(0, end - span.start))}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
        {open && (
          <div className="ar-trw__panel" role="region" aria-label={`Details: ${open.name}`}>
            <div className="ar-trw__panel-head">
              <span className="ar-trw__panel-title">{open.name}</span>
              <span className="ar-trw__kind">{KIND_LABEL[open.kind]}</span>
              <button type="button" className="ar-trw__close" aria-label="Close details" onClick={() => setOpen(null)}>
                ×
              </button>
            </div>
            <dl className="ar-trw__facts">
              {open.model && (
                <div>
                  <dt>Model</dt>
                  <dd>{open.model}</dd>
                </div>
              )}
              <div>
                <dt>Duration</dt>
                <dd>
                  {formatSpanDuration(Math.max(0, (open.end ?? now) - open.start))}
                  {open.status === "running" ? " so far" : ""}
                </dd>
              </div>
              <div>
                <dt>Started</dt>
                <dd>+{formatSpanDuration(open.start)}</dd>
              </div>
              {(open.tokensIn !== undefined || open.tokensOut !== undefined) && (
                <div>
                  <dt>Tokens</dt>
                  <dd>
                    {tokens(open.tokensIn ?? 0)} in · {tokens(open.tokensOut ?? 0)} out
                  </dd>
                </div>
              )}
              {(open.cost !== undefined || (open.children?.length ?? 0) > 0) && (
                <div>
                  <dt>Cost</dt>
                  <dd>
                    {formatCost(open.cost ?? 0)}
                    {(open.children?.length ?? 0) > 0 ? ` own · ${formatCost(totals(open).cost)} total` : ""}
                  </dd>
                </div>
              )}
            </dl>
            {open.error && <pre className="ar-trw__pre" data-bad="">{open.error}</pre>}
            {open.input && (
              <>
                <p className="ar-trw__pre-label">Input</p>
                <pre className="ar-trw__pre">{open.input}</pre>
              </>
            )}
            {open.output && (
              <>
                <p className="ar-trw__pre-label">Output</p>
                <pre className="ar-trw__pre">{open.output}</pre>
              </>
            )}
          </div>
        )}
      </section>
    </>
  );
}

const css = `
.ar-trw { min-width: 0; border-radius: var(--aui-radius-lg, 6px); background: var(--aui-surface, #fff); box-shadow: var(--aui-shadow-card, 0 0 0 1px #e2e6eb); color: var(--aui-ink, #0f1419); font-family: var(--aui-font, system-ui, sans-serif); font-size: 13px; overflow: hidden; }
.ar-trw__head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 12px 16px; border-bottom: 1px solid var(--aui-border, #e2e6eb); }
.ar-trw__title { margin: 0; font-size: 14px; font-weight: 600; }
.ar-trw__state { padding: 0 6px; border-radius: 999px; font-size: 11px; line-height: 18px; background: var(--aui-success-soft, #e8f4ee); color: var(--aui-success, #277350); }
.ar-trw__state[data-status="running"] { background: var(--aui-info-soft, #edf1f8); color: var(--aui-info, #3d5a99); }
.ar-trw__state[data-status="failed"] { background: var(--aui-danger-soft, #fdecec); color: var(--aui-danger, #c23838); }
.ar-trw__sum { display: flex; gap: 16px; margin: 0 0 0 auto; }
.ar-trw__sum > div { display: flex; gap: 6px; align-items: baseline; }
.ar-trw__sum dt { color: var(--aui-muted, #52606d); font-size: 12px; }
.ar-trw__sum dd { margin: 0; font-variant-numeric: tabular-nums; font-weight: 600; }
.ar-trw__axis, .ar-trw__row { display: grid; grid-template-columns: minmax(180px, 38%) 1fr; gap: 12px; padding: 0 16px; }
.ar-trw__axis { height: 22px; align-items: center; color: var(--aui-muted, #52606d); font-size: 11px; font-variant-numeric: tabular-nums; border-bottom: 1px solid var(--aui-border, #e2e6eb); }
.ar-trw__ticks { position: relative; height: 100%; margin-right: 36px; }
.ar-trw__ticks > span { position: absolute; top: 4px; transform: translateX(-50%); }
.ar-trw__ticks > span:first-child { transform: none; }
.ar-trw__ticks > span:last-child { transform: translateX(-100%); }
.ar-trw__tree { padding: 4px 0; }
.ar-trw__row { align-items: center; height: 28px; cursor: pointer; outline: none; }
.ar-trw__row:hover { background: var(--aui-subtle, #f4f6f8); }
.ar-trw__row[aria-selected="true"] { background: var(--aui-info-soft, #edf1f8); }
.ar-trw__row:focus-visible { box-shadow: inset 0 0 0 2px var(--aui-focus, #3d5a99); }
.ar-trw__label { display: flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; }
.ar-trw__fold { flex: none; display: inline-grid; place-items: center; width: 14px; height: 14px; color: var(--aui-muted, #52606d); font-size: 10px; transform: rotate(90deg); transition: transform 120ms ease; }
.ar-trw__fold[data-folded] { transform: none; }
.ar-trw__fold[data-leaf] { visibility: hidden; }
.ar-trw__icon { flex: none; display: inline-grid; place-items: center; width: 14px; height: 14px; }
.ar-trw__icon > svg, .ar-trw__icon > img { width: 14px; height: 14px; }
.ar-trw__swatch { width: 10px; height: 10px; border-radius: 3px; background: var(--ar-trw-kind); }
.ar-trw__name { overflow: hidden; text-overflow: ellipsis; }
.ar-trw__row[data-kind="agent"] .ar-trw__name, .ar-trw__row[data-kind="subagent"] .ar-trw__name { font-weight: 600; }
.ar-trw__detail { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--aui-muted, #52606d); }
.ar-trw__flag { flex: none; padding: 0 5px; border-radius: 999px; font-size: 10px; line-height: 16px; background: var(--aui-warning-soft, #fff5d6); color: var(--aui-warning, #875e00); }
.ar-trw__flag[data-bad] { background: var(--aui-danger-soft, #fdecec); color: var(--aui-danger, #c23838); }
.ar-trw__lane { position: relative; height: 100%; margin-right: 36px; }
.ar-trw__bar { position: absolute; top: 9px; height: 10px; min-width: 2px; border-radius: 2px; background: var(--ar-trw-kind); }
.ar-trw__row[data-status="running"] .ar-trw__bar { animation: ar-trw-pulse 1.4s ease-in-out infinite; }
.ar-trw__row[data-status="failed"] .ar-trw__bar { background: var(--aui-red, #eb5757); }
.ar-trw__dur { position: absolute; top: 7px; margin-left: 6px; font-size: 11px; color: var(--aui-muted, #52606d); font-variant-numeric: tabular-nums; white-space: nowrap; }
.ar-trw__row[data-kind="agent"] { --ar-trw-kind: var(--aui-primary, #101a38); }
.ar-trw__row[data-kind="subagent"] { --ar-trw-kind: var(--aui-purple, #6d4ab8); }
.ar-trw__row[data-kind="llm"] { --ar-trw-kind: var(--aui-blue, #3d5a99); }
.ar-trw__row[data-kind="tool"] { --ar-trw-kind: #2a9d8f; }
.ar-trw__panel { margin: 4px 16px 16px; padding: 10px 12px; border-radius: var(--aui-radius, 4px); background: var(--aui-subtle, #f4f6f8); }
.ar-trw__panel-head { display: flex; align-items: center; gap: 8px; }
.ar-trw__panel-title { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.ar-trw__kind { color: var(--aui-muted, #52606d); font-size: 12px; }
.ar-trw__close { margin-left: auto; width: 22px; height: 22px; padding: 0; border: 0; border-radius: var(--aui-radius-sm, 3px); background: transparent; color: var(--aui-muted, #52606d); font-size: 16px; line-height: 1; cursor: pointer; }
.ar-trw__close:focus-visible { outline: 2px solid var(--aui-focus, #3d5a99); }
.ar-trw__facts { display: flex; flex-wrap: wrap; gap: 4px 18px; margin: 8px 0 0; }
.ar-trw__facts dt { color: var(--aui-muted, #52606d); font-size: 11px; }
.ar-trw__facts dd { margin: 0; font-variant-numeric: tabular-nums; }
.ar-trw__pre-label { margin: 10px 0 4px; color: var(--aui-muted, #52606d); font-size: 11px; }
.ar-trw__pre { margin: 0; padding: 8px; border-radius: var(--aui-radius-sm, 3px); background: var(--aui-surface, #fff); font-family: var(--aui-font-mono, ui-monospace, monospace); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 200px; overflow: auto; }
.ar-trw__pre[data-bad] { margin-top: 8px; color: var(--aui-danger, #c23838); background: var(--aui-danger-soft, #fdecec); }
@keyframes ar-trw-pulse { 50% { opacity: 0.55; } }
@media (prefers-reduced-motion: reduce) { .ar-trw__row[data-status="running"] .ar-trw__bar { animation: none; } .ar-trw__fold { transition: none; } }
`;
