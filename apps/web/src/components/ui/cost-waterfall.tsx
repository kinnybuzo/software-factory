"use client";

/*
 * CostWaterfall: where a run's money (or tokens) went, step by step. Each row's bar starts where
 * the previous steps left the running total and spans the step's own share, so the bars read as
 * a waterfall that ends at the run's total. Written for Agentrail; Apache-2.0 like the rest of
 * the repo.
 *
 * A sub-agent's share is its own amount plus its children's. Folding a sub-agent shows that sum
 * as one bar; unfolding draws its children's bars inside the same span. Rows are a tree with a
 * roving focus (Up/Down, Right/Left to unfold/fold, Enter for details). The header switch flips
 * every bar between cost and tokens.
 */

import { useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";

export type CostStepKind = "agent" | "llm" | "tool";

export type CostStepStatus = "running" | "done" | "failed";

export type CostMode = "cost" | "tokens";

export type CostStep = {
  id: string;
  name: string;
  kind: CostStepKind;
  status: CostStepStatus;
  /** Model of an LLM call or a sub-agent, shown muted after the name */
  model?: string;
  /** Muted words after the name when there is no model */
  detail?: string;
  /** Small mark; defaults to a swatch in the kind's color */
  icon?: ReactNode;
  /** The step's own usage; a sub-agent's children are added on top */
  tokensIn?: number;
  tokensOut?: number;
  cost?: number;
  /** Duration (or time so far), in ms */
  duration?: number;
  /** Excerpts for the details: prompt or input, and response or output */
  input?: string;
  output?: string;
  /** What went wrong, for a failed step */
  error?: string;
  children?: CostStep[];
};

export type CostWaterfallProps = {
  /** The run's steps in order; sub-agents hold theirs as children */
  steps: CostStep[];
  /** What the run is about, muted next to the title */
  task?: string;
  /** Overrides the derived state: Live while a step runs, else Done or Failed */
  status?: CostStepStatus;
  /** Controlled measure */
  mode?: CostMode;
  defaultMode?: CostMode;
  onModeChange?: (mode: CostMode) => void;
  /** Controlled ids of folded sub-agents */
  collapsed?: string[];
  defaultCollapsed?: string[];
  onCollapsedChange?: (collapsed: string[]) => void;
  /** Controlled id of the step whose details are open */
  openId?: string | null;
  defaultOpenId?: string | null;
  onOpenChange?: (id: string | null, step?: CostStep) => void;
  /** Formats costs; defaults to dollars */
  formatCost?: (amount: number) => string;
  /** The rows scroll past this height (px); header and column heads stay */
  maxHeight?: number;
  title?: string;
  className?: string;
};

const dollars = (n: number) => `$${n === 0 ? "0" : n < 0.01 ? n.toFixed(4) : n < 1 ? n.toFixed(3) : n.toFixed(2)}`;
const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

/**
 * "850ms", "4.2s", "37s", "2m 5s", as TraceWaterfall's `formatSpanDuration`. Each branch rounds to
 * the precision it shows before choosing the unit, so 119.6s is "2m 0s", never "1m 60s".
 */
export function formatStepDuration(d: number): string {
  if (Math.round(d) < 1000) return `${Math.round(d)}ms`;
  const tenths = Math.round(d / 100);
  if (tenths < 100) return `${(tenths / 10).toFixed(1)}s`;
  const s = Math.round(d / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

type Sum = { cost: number; tokens: number; tin: number; tout: number };

function sumOf(step: CostStep): Sum {
  const own: Sum = { cost: step.cost ?? 0, tin: step.tokensIn ?? 0, tout: step.tokensOut ?? 0, tokens: (step.tokensIn ?? 0) + (step.tokensOut ?? 0) };
  for (const c of step.children ?? []) {
    const s = sumOf(c);
    own.cost += s.cost;
    own.tin += s.tin;
    own.tout += s.tout;
    own.tokens += s.tokens;
  }
  return own;
}

type Row = { step: CostStep; depth: number; parent: string | null; from: number; amount: number; total: Sum };

function anyStatus(steps: CostStep[], status: CostStepStatus): boolean {
  return steps.some((s) => s.status === status || anyStatus(s.children ?? [], status));
}

function findStep(steps: CostStep[], id: string): CostStep | null {
  for (const s of steps) {
    if (s.id === id) return s;
    const hit = findStep(s.children ?? [], id);
    if (hit) return hit;
  }
  return null;
}

export function CostWaterfall({
  steps,
  task,
  status: statusProp,
  mode: modeProp,
  defaultMode = "cost",
  onModeChange,
  collapsed: collapsedProp,
  defaultCollapsed = [],
  onCollapsedChange,
  openId: openProp,
  defaultOpenId = null,
  onOpenChange,
  formatCost = dollars,
  maxHeight,
  title = "Cost",
  className,
}: CostWaterfallProps) {
  const uid = useId();
  const treeRef = useRef<HTMLDivElement>(null);
  const [ownMode, setOwnMode] = useState<CostMode>(defaultMode);
  const mode = modeProp ?? ownMode;
  const [ownCollapsed, setOwnCollapsed] = useState(defaultCollapsed);
  const collapsed = collapsedProp ?? ownCollapsed;
  const [ownOpen, setOwnOpen] = useState<string | null>(defaultOpenId);
  const openId = openProp !== undefined ? openProp : ownOpen;
  const [focusId, setFocusId] = useState<string | null>(null);

  const pick = (s: Sum) => (mode === "cost" ? s.cost : s.tokens);
  const show = (n: number) => (mode === "cost" ? formatCost(n) : tokens(n));

  const { rows, grand } = useMemo(() => {
    const out: Row[] = [];
    let cursor = 0;
    const visit = (list: CostStep[], depth: number, parent: string | null) => {
      for (const step of list) {
        const total = sumOf(step);
        const amount = mode === "cost" ? total.cost : total.tokens;
        const ownAmount = mode === "cost" ? (step.cost ?? 0) : (step.tokensIn ?? 0) + (step.tokensOut ?? 0);
        const kids = step.children ?? [];
        const folded = collapsed.includes(step.id);
        out.push({ step, depth, parent, from: cursor, amount, total });
        if (kids.length && !folded) {
          // The parent's own share comes first, then its children's bars inside its span
          cursor += ownAmount;
          visit(kids, depth + 1, step.id);
        } else cursor += amount;
      }
    };
    visit(steps, 0, null);
    const all = steps.reduce<Sum>(
      (acc, s) => {
        const t = sumOf(s);
        return { cost: acc.cost + t.cost, tokens: acc.tokens + t.tokens, tin: acc.tin + t.tin, tout: acc.tout + t.tout };
      },
      { cost: 0, tokens: 0, tin: 0, tout: 0 },
    );
    return { rows: out, grand: all };
  }, [steps, collapsed, mode]);

  const scale = Math.max(pick(grand), 1e-9);
  const derived: CostStepStatus = anyStatus(steps, "running") ? "running" : anyStatus(steps, "failed") ? "failed" : "done";
  const status = statusProp ?? derived;
  const open = openId ? findStep(steps, openId) : null;

  const setMode = (m: CostMode) => {
    if (modeProp === undefined) setOwnMode(m);
    onModeChange?.(m);
  };
  const setCollapsed = (next: string[]) => {
    if (collapsedProp === undefined) setOwnCollapsed(next);
    onCollapsedChange?.(next);
  };
  const toggleFold = (id: string) => setCollapsed(collapsed.includes(id) ? collapsed.filter((x) => x !== id) : [...collapsed, id]);
  const setOpen = (step: CostStep | null) => {
    const id = step && step.id !== openId ? step.id : null;
    if (openProp === undefined) setOwnOpen(id);
    onOpenChange?.(id, id && step ? step : undefined);
  };

  const focusRow = (id: string) => {
    setFocusId(id);
    treeRef.current?.querySelector<HTMLElement>(`[data-step="${CSS.escape(id)}"]`)?.focus();
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>, i: number) => {
    const { step, parent } = rows[i];
    const kids = step.children?.length ?? 0;
    const folded = collapsed.includes(step.id);
    switch (e.key) {
      case "ArrowDown":
        if (i < rows.length - 1) focusRow(rows[i + 1].step.id);
        break;
      case "ArrowUp":
        if (i > 0) focusRow(rows[i - 1].step.id);
        break;
      case "Home":
        if (rows.length) focusRow(rows[0].step.id);
        break;
      case "End":
        if (rows.length) focusRow(rows[rows.length - 1].step.id);
        break;
      case "ArrowRight":
        if (kids && folded) toggleFold(step.id);
        else if (kids && i < rows.length - 1) focusRow(rows[i + 1].step.id);
        break;
      case "ArrowLeft":
        if (kids && !folded) toggleFold(step.id);
        else if (parent) focusRow(parent);
        break;
      case "Enter":
      case " ":
        setOpen(step);
        break;
      case "Escape":
        if (openId) setOpen(null);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const tabStop = focusId && rows.some((r) => r.step.id === focusId) ? focusId : rows[0]?.step.id;
  const rowsStyle: CSSProperties | undefined = maxHeight ? { maxHeight, overflowY: "auto" } : undefined;

  return (
    <>
      <style href="ar-cost-waterfall" precedence="default">
        {css}
      </style>
      <section className={["ar-cwf", className].filter(Boolean).join(" ")} aria-labelledby={`${uid}-t`}>
        <header className="ar-cwf__head">
          <div className="ar-cwf__heading">
            <h3 id={`${uid}-t`} className="ar-cwf__title">
              {title}
            </h3>
            {task && <span className="ar-cwf__task">{task}</span>}
          </div>
          <span className="ar-cwf__state" data-status={status}>
            {status === "running" ? "Live" : status === "failed" ? "Failed" : "Done"}
          </span>
          <dl className="ar-cwf__sum">
            <div>
              <dt>Cost</dt>
              <dd>{formatCost(grand.cost)}</dd>
            </div>
            <div>
              <dt>Tokens</dt>
              <dd>{tokens(grand.tokens)}</dd>
            </div>
          </dl>
          <div className="ar-cwf__switch" role="radiogroup" aria-label="Measure">
            {(["cost", "tokens"] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="radio"
                aria-checked={mode === m}
                tabIndex={mode === m ? 0 : -1}
                onClick={() => setMode(m)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                    e.preventDefault();
                    const next = m === "cost" ? "tokens" : "cost";
                    setMode(next);
                    (e.currentTarget.parentElement?.querySelector(`[data-mode="${next}"]`) as HTMLElement | null)?.focus();
                  }
                }}
                data-mode={m}
              >
                {m === "cost" ? "Cost" : "Tokens"}
              </button>
            ))}
          </div>
        </header>
        <div className="ar-cwf__cols" aria-hidden="true">
          <span>Step</span>
          <span className="ar-cwf__num">{mode === "cost" ? "Cost" : "Tokens"}</span>
          <span>Share of total</span>
        </div>
        {rows.length === 0 ? (
          <p className="ar-cwf__empty">No steps yet</p>
        ) : (
          <div ref={treeRef} className="ar-cwf__rows" role="tree" aria-label={title} style={rowsStyle}>
            {rows.map((r, i) => {
              const { step, depth } = r;
              const kids = step.children?.length ?? 0;
              const folded = collapsed.includes(step.id);
              const left = (r.from / scale) * 100;
              const width = (r.amount / scale) * 100;
              const share = pick(grand) > 0 ? Math.round((r.amount / pick(grand)) * 100) : 0;
              return (
                <div
                  key={step.id}
                  className="ar-cwf__row"
                  role="treeitem"
                  aria-level={depth + 1}
                  aria-expanded={kids ? !folded : undefined}
                  aria-selected={openId === step.id}
                  data-step={step.id}
                  data-kind={step.kind}
                  data-status={step.status}
                  tabIndex={step.id === tabStop ? 0 : -1}
                  onFocus={() => setFocusId(step.id)}
                  onClick={() => setOpen(step)}
                  onKeyDown={(e) => onKey(e, i)}
                >
                  <span className="ar-cwf__label" style={{ paddingLeft: depth * 14 }}>
                    {kids > 0 ? (
                      <span
                        className="ar-cwf__fold"
                        data-folded={folded ? "" : undefined}
                        aria-hidden="true"
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleFold(step.id);
                        }}
                      >
                        ▸
                      </span>
                    ) : (
                      <span className="ar-cwf__fold" data-leaf="" aria-hidden="true" />
                    )}
                    <span className="ar-cwf__icon" aria-hidden="true">
                      {step.icon ?? <span className="ar-cwf__swatch" />}
                    </span>
                    <span className="ar-cwf__name">{step.name}</span>
                    {(step.model ?? step.detail) && <span className="ar-cwf__detail">{step.model ?? step.detail}</span>}
                    {step.status === "running" && <span className="ar-cwf__flag">running</span>}
                    {step.status === "failed" && <span className="ar-cwf__flag" data-bad="">failed</span>}
                  </span>
                  <span className="ar-cwf__num">{show(r.amount)}</span>
                  <span className="ar-cwf__lane">
                    <span className="ar-cwf__bar" data-group={kids && !folded ? "" : undefined} style={{ left: `${left}%`, width: `${Math.max(width, r.amount > 0 ? 0.5 : 0)}%` }} />
                    <span className="ar-cwf__share">{share}%</span>
                  </span>
                </div>
              );
            })}
          </div>
        )}
        {open && (
          <div className="ar-cwf__panel" role="region" aria-label={`Details: ${open.name}`}>
            <div className="ar-cwf__panel-head">
              <span className="ar-cwf__panel-title">{open.name}</span>
              {open.model && <span className="ar-cwf__detail">{open.model}</span>}
              <button type="button" className="ar-cwf__close" aria-label="Close details" onClick={() => setOpen(null)}>
                ×
              </button>
            </div>
            <dl className="ar-cwf__facts">
              <div>
                <dt>Cost</dt>
                <dd>
                  {formatCost(open.cost ?? 0)}
                  {(open.children?.length ?? 0) > 0 ? ` own · ${formatCost(sumOf(open).cost)} total` : ""}
                </dd>
              </div>
              <div>
                <dt>Tokens</dt>
                <dd>
                  {tokens(open.tokensIn ?? 0)} in · {tokens(open.tokensOut ?? 0)} out
                </dd>
              </div>
              {open.duration !== undefined && (
                <div>
                  <dt>{open.status === "running" ? "Running for" : "Took"}</dt>
                  <dd>{formatStepDuration(open.duration)}</dd>
                </div>
              )}
            </dl>
            {open.error && <pre className="ar-cwf__pre" data-bad="">{open.error}</pre>}
            {open.input && (
              <>
                <p className="ar-cwf__pre-label">Input</p>
                <pre className="ar-cwf__pre">{open.input}</pre>
              </>
            )}
            {open.output && (
              <>
                <p className="ar-cwf__pre-label">Output</p>
                <pre className="ar-cwf__pre">{open.output}</pre>
              </>
            )}
          </div>
        )}
      </section>
    </>
  );
}

const css = `
.ar-cwf { min-width: 0; border-radius: var(--aui-radius-lg, 6px); background: var(--aui-surface, #fff); box-shadow: var(--aui-shadow-card, 0 0 0 1px #e2e6eb); color: var(--aui-ink, #0f1419); font-family: var(--aui-font, system-ui, sans-serif); font-size: 13px; overflow: hidden; }
.ar-cwf__head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 12px 16px; border-bottom: 1px solid var(--aui-border, #e2e6eb); }
.ar-cwf__heading { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.ar-cwf__title { margin: 0; font-size: 14px; font-weight: 600; white-space: nowrap; }
.ar-cwf__task { color: var(--aui-muted, #52606d); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ar-cwf__state { padding: 0 6px; border-radius: 999px; font-size: 11px; line-height: 18px; background: var(--aui-success-soft, #e8f4ee); color: var(--aui-success, #277350); }
.ar-cwf__state[data-status="running"] { background: var(--aui-info-soft, #edf1f8); color: var(--aui-info, #3d5a99); }
.ar-cwf__state[data-status="failed"] { background: var(--aui-danger-soft, #fdecec); color: var(--aui-danger, #c23838); }
.ar-cwf__sum { display: flex; gap: 14px; margin: 0 0 0 auto; }
.ar-cwf__sum > div { display: flex; gap: 6px; align-items: baseline; }
.ar-cwf__sum dt { color: var(--aui-muted, #52606d); font-size: 12px; }
.ar-cwf__sum dd { margin: 0; font-weight: 600; font-variant-numeric: tabular-nums; }
.ar-cwf__switch { display: inline-flex; padding: 2px; border-radius: var(--aui-radius, 4px); background: var(--aui-subtle, #f4f6f8); }
.ar-cwf__switch button { height: 24px; padding: 0 10px; border: 0; border-radius: var(--aui-radius-sm, 3px); background: transparent; color: var(--aui-muted, #52606d); font: inherit; font-size: 12px; cursor: pointer; }
.ar-cwf__switch button[aria-checked="true"] { background: var(--aui-surface, #fff); color: var(--aui-ink, #0f1419); box-shadow: 0 0 0 1px var(--aui-border, #e2e6eb); }
.ar-cwf__switch button:focus-visible, .ar-cwf__close:focus-visible { outline: 2px solid var(--aui-focus, #3d5a99); outline-offset: 1px; }
.ar-cwf__cols, .ar-cwf__row { display: grid; grid-template-columns: minmax(160px, 38%) 72px 1fr; gap: 12px; padding: 0 16px; align-items: center; }
.ar-cwf__cols { height: 26px; color: var(--aui-muted, #52606d); font-size: 11px; border-bottom: 1px solid var(--aui-border, #e2e6eb); }
.ar-cwf__num { text-align: right; font-variant-numeric: tabular-nums; }
.ar-cwf__empty { margin: 0; padding: 16px; color: var(--aui-muted, #52606d); }
.ar-cwf__rows { padding: 4px 0; }
.ar-cwf__row { height: 28px; cursor: pointer; outline: none; }
.ar-cwf__row:hover { background: var(--aui-subtle, #f4f6f8); }
.ar-cwf__row[aria-selected="true"] { background: var(--aui-info-soft, #edf1f8); }
.ar-cwf__row:focus-visible { box-shadow: inset 0 0 0 2px var(--aui-focus, #3d5a99); }
.ar-cwf__label { display: flex; align-items: center; gap: 6px; min-width: 0; white-space: nowrap; }
.ar-cwf__fold { flex: none; display: inline-grid; place-items: center; width: 14px; height: 14px; color: var(--aui-muted, #52606d); font-size: 10px; transform: rotate(90deg); transition: transform 120ms ease; }
.ar-cwf__fold[data-folded] { transform: none; }
.ar-cwf__fold[data-leaf] { visibility: hidden; }
.ar-cwf__icon { flex: none; display: inline-grid; place-items: center; width: 14px; height: 14px; }
.ar-cwf__icon > svg, .ar-cwf__icon > img { width: 14px; height: 14px; }
.ar-cwf__swatch { width: 10px; height: 10px; border-radius: 3px; background: var(--ar-cwf-kind); }
.ar-cwf__name { overflow: hidden; text-overflow: ellipsis; }
.ar-cwf__row[data-kind="agent"] .ar-cwf__name { font-weight: 600; }
.ar-cwf__detail { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--aui-muted, #52606d); }
.ar-cwf__flag { flex: none; padding: 0 5px; border-radius: 999px; font-size: 10px; line-height: 16px; background: var(--aui-info-soft, #edf1f8); color: var(--aui-info, #3d5a99); }
.ar-cwf__flag[data-bad] { background: var(--aui-danger-soft, #fdecec); color: var(--aui-danger, #c23838); }
.ar-cwf__lane { position: relative; height: 100%; margin-right: 36px; }
.ar-cwf__lane::before { content: ""; position: absolute; left: 0; right: 0; top: 50%; height: 1px; background: var(--aui-border, #e2e6eb); }
.ar-cwf__bar { position: absolute; top: 8px; height: 12px; border-radius: 2px; background: var(--ar-cwf-kind); }
.ar-cwf__bar[data-group] { opacity: 0.3; }
.ar-cwf__row[data-status="running"] .ar-cwf__bar { animation: ar-cwf-pulse 1.4s ease-in-out infinite; }
.ar-cwf__row[data-status="failed"] .ar-cwf__bar { background: var(--aui-red, #eb5757); }
.ar-cwf__share { position: absolute; right: -36px; top: 7px; width: 32px; text-align: right; font-size: 11px; color: var(--aui-muted, #52606d); font-variant-numeric: tabular-nums; }
.ar-cwf__row[data-kind="agent"] { --ar-cwf-kind: var(--aui-purple, #6d4ab8); }
.ar-cwf__row[data-kind="llm"] { --ar-cwf-kind: var(--aui-blue, #3d5a99); }
.ar-cwf__row[data-kind="tool"] { --ar-cwf-kind: #2a9d8f; }
.ar-cwf__panel { margin: 4px 16px 16px; padding: 10px 12px; border-radius: var(--aui-radius, 4px); background: var(--aui-subtle, #f4f6f8); }
.ar-cwf__panel-head { display: flex; align-items: center; gap: 8px; }
.ar-cwf__panel-title { font-weight: 600; min-width: 0; overflow-wrap: anywhere; }
.ar-cwf__close { margin-left: auto; width: 22px; height: 22px; padding: 0; border: 0; border-radius: var(--aui-radius-sm, 3px); background: transparent; color: var(--aui-muted, #52606d); font-size: 16px; line-height: 1; cursor: pointer; }
.ar-cwf__facts { display: flex; flex-wrap: wrap; gap: 4px 18px; margin: 8px 0 0; }
.ar-cwf__facts dt { color: var(--aui-muted, #52606d); font-size: 11px; }
.ar-cwf__facts dd { margin: 0; font-variant-numeric: tabular-nums; }
.ar-cwf__pre-label { margin: 10px 0 4px; color: var(--aui-muted, #52606d); font-size: 11px; }
.ar-cwf__pre { margin: 0; padding: 8px; border-radius: var(--aui-radius-sm, 3px); background: var(--aui-surface, #fff); font-family: var(--aui-font-mono, ui-monospace, monospace); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 200px; overflow: auto; }
.ar-cwf__pre[data-bad] { margin-top: 8px; color: var(--aui-danger, #c23838); background: var(--aui-danger-soft, #fdecec); }
@keyframes ar-cwf-pulse { 50% { opacity: 0.55; } }
@media (prefers-reduced-motion: reduce) { .ar-cwf__row[data-status="running"] .ar-cwf__bar { animation: none; } .ar-cwf__fold { transition: none; } }
`;
