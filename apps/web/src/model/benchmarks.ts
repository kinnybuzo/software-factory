/**
 * Pure Pareto scatter geometry & benchmark comparison models (ADR-0028).
 * Zero React/DOM imports so tests run under both Node 24 Vitest and Bun.
 */
import type {
  BenchmarkReportView,
  BenchmarkVariantMetricsView,
  ParetoObjective,
} from "@agentrail/contracts";

export interface ParetoPlotPoint {
  id: string;
  label: string;
  baseline: boolean;
  isPareto: boolean;
  recommendedRoles: string[];
  xValue: number;
  yValue: number;
  /** Pixel coordinates inside the chart plot area. */
  cx: number;
  cy: number;
  /** Vertical 95% CI bar endpoints in pixels. */
  ciTopY: number;
  ciBottomY: number;
  variant: BenchmarkVariantMetricsView;
}

export interface ParetoPlotLayout {
  width: number;
  height: number;
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
  xLabel: string;
  yLabel: string;
  xTicks: Array<{ value: number; x: number; text: string }>;
  yTicks: Array<{ value: number; y: number; text: string }>;
  points: ParetoPlotPoint[];
  frontierPolyline: string;
  frontierArea: string;
}

export function benchmarkCostAvailable(
  value: BenchmarkVariantMetricsView | BenchmarkVariantMetricsView["cases"][number],
): boolean {
  return !("costComplete" in value) || value.costComplete !== false;
}

export function formatBenchmarkCost(usd: number | null): string {
  if (usd === null) return "—";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

/**
 * "850ms", "16.5s", "2m 5s". Each branch rounds to the precision it shows before choosing the
 * unit, so 999.6ms is "1.0s", 59.96s is "1m" and 119.5s is "2m", never "60.0s" or "1m 60s".
 */
export function formatBenchmarkLatency(ms: number | null): string {
  if (ms === null) return "—";
  if (Math.round(ms) < 1000) return `${Math.round(ms)}ms`;
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
}

export function formatQualityPct(score: number): string {
  return `${Math.round(score * 100)}%`;
}

export function variantDeltaVsBaseline(
  variant: BenchmarkVariantMetricsView,
  baseline: BenchmarkVariantMetricsView | undefined,
): { qualityPts: number | null; costPct: number | null; latencyPct: number | null } {
  if (!baseline || variant.id === baseline.id) {
    return { qualityPts: null, costPct: null, latencyPct: null };
  }
  const qualityPts = Math.round((variant.qualityScore - baseline.qualityScore) * 100);
  const costPct =
    benchmarkCostAvailable(variant) &&
    benchmarkCostAvailable(baseline) &&
    baseline.medianCostUsd > 0
      ? Math.round(
          ((variant.medianCostUsd - baseline.medianCostUsd) / baseline.medianCostUsd) * 100,
        )
      : null;
  const latencyPct =
    baseline.medianLatencyMs > 0
      ? Math.round(
          ((variant.medianLatencyMs - baseline.medianLatencyMs) / baseline.medianLatencyMs) * 100,
        )
      : null;
  return { qualityPts, costPct, latencyPct };
}

/** Computes responsive SVG coordinates for the Pareto scatter plot and frontier curve. */
export function buildParetoPlotLayout(
  report: BenchmarkReportView,
  objective: ParetoObjective,
  size: { width?: number; height?: number } = {},
): ParetoPlotLayout {
  const width = size.width ?? 640;
  const height = size.height ?? 300;
  const padLeft = 56;
  const padRight = 28;
  const padTop = 22;
  const padBottom = 42;
  const plotW = Math.max(120, width - padLeft - padRight);
  const plotH = Math.max(120, height - padTop - padBottom);

  const xOf = (v: BenchmarkVariantMetricsView) =>
    objective === "cost_vs_quality" ? v.medianCostUsd : v.medianLatencyMs / 1000;

  const variants =
    objective === "cost_vs_quality"
      ? report.variants.filter(benchmarkCostAvailable)
      : report.variants;
  const xs = variants.map(xOf);
  const rawMaxX = xs.length > 0 ? Math.max(...xs) : 1;
  const xMin = 0;
  const xMax = Math.max(rawMaxX * 1.15, objective === "cost_vs_quality" ? 0.5 : 5);

  const mapX = (x: number) => padLeft + ((x - xMin) / (xMax - xMin || 1)) * plotW;
  const mapY = (y: number) => padTop + (1 - Math.max(0, Math.min(1, y))) * plotH;

  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((t) => {
    const val = xMin + t * (xMax - xMin);
    return {
      value: val,
      x: mapX(val),
      text: objective === "cost_vs_quality" ? `$${val.toFixed(2)}` : `${val.toFixed(0)}s`,
    };
  });

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((val) => ({
    value: val,
    y: mapY(val),
    text: `${Math.round(val * 100)}%`,
  }));

  const frontierIds =
    objective === "cost_vs_quality"
      ? report.frontiers.costVsQuality
      : report.frontiers.latencyVsQuality;
  const frontierSet = new Set(frontierIds);

  const rolesFor = (id: string): string[] => {
    const roles: string[] = [];
    if (report.recommendations.bestValue === id) roles.push("Best value");
    if (report.recommendations.bestQuality === id) roles.push("Best quality");
    if (report.recommendations.fastestPassing === id) roles.push("Fastest");
    return roles;
  };

  const points: ParetoPlotPoint[] = variants.map((variant) => {
    const xValue = xOf(variant);
    const yValue = variant.qualityScore;
    const cx = Math.round(mapX(xValue) * 10) / 10;
    const cy = Math.round(mapY(yValue) * 10) / 10;
    const ciTopY = Math.round(mapY(Math.min(1, yValue + variant.qualityCiHalfWidth)) * 10) / 10;
    const ciBottomY = Math.round(mapY(Math.max(0, yValue - variant.qualityCiHalfWidth)) * 10) / 10;
    return {
      id: variant.id,
      label: variant.label,
      baseline: variant.baseline,
      isPareto: frontierSet.has(variant.id),
      recommendedRoles: rolesFor(variant.id),
      xValue,
      yValue,
      cx,
      cy,
      ciTopY,
      ciBottomY,
      variant,
    };
  });

  const byId = new Map(points.map((pt) => [pt.id, pt]));
  const frontierPts = frontierIds
    .map((id) => byId.get(id))
    .filter((pt): pt is ParetoPlotPoint => pt !== undefined);

  const frontierPolyline = frontierPts.map((pt) => `${pt.cx},${pt.cy}`).join(" ");
  const bottomY = padTop + plotH;
  const frontierArea =
    frontierPts.length >= 2
      ? `${frontierPts[0]!.cx},${bottomY} ${frontierPolyline} ${frontierPts.at(-1)!.cx},${bottomY}`
      : "";

  return {
    width,
    height,
    padLeft,
    padRight,
    padTop,
    padBottom,
    xLabel:
      objective === "cost_vs_quality"
        ? "Median cost per run (USD — lower is better)"
        : "Median latency per run (seconds — lower is better)",
    yLabel: "Quality / gate pass rate (higher is better)",
    xTicks,
    yTicks,
    points,
    frontierPolyline,
    frontierArea,
  };
}
