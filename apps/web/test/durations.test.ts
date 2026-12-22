/**
 * Duration formatters round to the precision they show before they split a duration into units, so
 * a value just under a minute or an hour carries into it: `2h`, never `1h 60m`.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatStepDuration } from "../src/components/ui/cost-waterfall.tsx";
import { formatSpanDuration } from "../src/components/ui/trace-waterfall.tsx";
import { minutes } from "../src/lib/format.ts";
import { formatBenchmarkLatency } from "../src/model/benchmarks.ts";

const MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000, ms: 1 } as const;
type Unit = keyof typeof MS;
/** What each unit stays below when a larger one could show it instead. */
const LIMIT: Record<Exclude<Unit, "d">, number> = { h: 24, m: 60, s: 60, ms: 1000 };

function parts(text: string): { value: number; unit: Unit }[] {
  return text.split(" ").map((token) => {
    const match = /^(\d+(?:\.\d)?)(d|h|m|s|ms)$/.exec(token);
    if (!match) throw new Error(`not a duration: ${JSON.stringify(text)}`);
    return { value: Number(match[1]), unit: match[2] as Unit };
  });
}

/**
 * Every unit below its limit, except `top`, the largest unit the formatter has (benchmark latency
 * shows an hour as `60m`); and the text within one of its smallest unit of `ms`.
 */
function wellFormed(text: string, ms: number, top: Unit): boolean {
  const ps = parts(text);
  const total = ps.reduce((sum, p) => sum + p.value * MS[p.unit], 0);
  const last = ps[ps.length - 1];
  const step = last === undefined ? 1 : MS[last.unit] / (Number.isInteger(last.value) ? 1 : 10);
  const below = (p: { value: number; unit: Unit }) =>
    p.unit === top || p.unit === "d" || p.value < LIMIT[p.unit];
  return ps.every(below) && Math.abs(total - ms) < step;
}

const table = <T>(f: (x: number) => T, cases: [number, T][]) => {
  expect(cases.map(([x]) => [x, f(x)])).toEqual(cases);
};

describe("minutes", () => {
  it("carries a fraction just under an hour or a day into it", () => {
    table(minutes, [
      [0, "0m"],
      [45, "45m"],
      [59.4, "59m"],
      [59.6, "1h"],
      [60, "1h"],
      [119.5, "2h"],
      [125, "2h 5m"],
      [1439.4, "23h 59m"],
      [1439.6, "1d 0h"],
      [1500, "1d 1h"],
    ]);
  });

  it("never shows 60 of a unit, for any duration up to a year", () => {
    // Durations up to a year, and as many within a minute below a whole hour, where it used to slip.
    const justUnderAnHour = fc
      .integer({ min: 1, max: 48 })
      .chain((h) => fc.double({ min: h * 60 - 1, max: h * 60, noNaN: true }));
    fc.assert(
      fc.property(
        fc.oneof(fc.double({ min: 0, max: 525_600, noNaN: true }), justUnderAnHour),
        (m) => wellFormed(minutes(m), m * MS.m, "d"),
      ),
    );
  });
});

describe("formatBenchmarkLatency", () => {
  it("rounds to what it shows before it picks the unit", () => {
    table(formatBenchmarkLatency, [
      [850, "850ms"],
      [999.4, "999ms"],
      [999.6, "1.0s"],
      [16_500, "16.5s"],
      [59_940, "59.9s"],
      [59_960, "1m"],
      [119_400, "1m 59s"],
      [119_500, "2m"],
      [179_600, "3m"],
      [125_000, "2m 5s"],
    ]);
    expect(formatBenchmarkLatency(null)).toBe("—");
  });

  it("never shows 60 of a unit below minutes, for any latency up to a day", () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: MS.d, noNaN: true }), (ms) =>
        wellFormed(formatBenchmarkLatency(ms), ms, "m"),
      ),
    );
  });
});

describe("the waterfalls' span and step durations", () => {
  for (const [name, format] of [
    ["formatSpanDuration", formatSpanDuration],
    ["formatStepDuration", formatStepDuration],
  ] as const) {
    it(`${name} rounds to what it shows before it picks the unit`, () => {
      table(format, [
        [0, "0ms"],
        [999.6, "1.0s"],
        [4200, "4.2s"],
        [9940, "9.9s"],
        [9960, "10s"],
        [37_000, "37s"],
        [59_600, "1m 0s"],
        [119_400, "1m 59s"],
        [119_600, "2m 0s"],
        [125_000, "2m 5s"],
      ]);
    });

    it(`${name} never shows 60 of a unit, for any span up to a day`, () => {
      fc.assert(
        fc.property(fc.double({ min: 0, max: MS.d, noNaN: true }), (ms) =>
          wellFormed(format(ms), ms, "m"),
        ),
      );
    });
  }
});
