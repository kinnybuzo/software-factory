import { expect, it } from "vitest";
import { attemptPrices } from "../src/up-executor.ts";
import { parseWorkerArgs } from "../src/worker-args.ts";

it("accepts an optional worker price file and rejects a missing path", () => {
  const args = ["--pool", "local", "--coordinator", "unix:/s.sock", "--prices"];
  expect(parseWorkerArgs([...args, "rates.json"])).toMatchObject({
    ok: true,
    args: { prices: "rates.json" },
  });
  expect(parseWorkerArgs([...args, "--ready-json"])).toMatchObject({ ok: false });
});
it("scopes bare harness prices to one provider and one attempt", () => {
  const cheap = { inputPerMTok: 1, outputPerMTok: 2 };
  const other = { inputPerMTok: 2, outputPerMTok: 4 };
  const table = { "openai/same": cheap, "anthropic/*": other };
  const get = (model: string) => attemptPrices({ model, harness: "codex" }, table).priceTable?.same;
  expect(get("openai/same")).toEqual(cheap);
  expect(get("anthropic/same")).toEqual(other);
  expect(get("openai/unknown")).toBeUndefined();
  expect(table).not.toHaveProperty("same");
});

it("does not pass unrelated provider selectors or model aliases to the driver", () => {
  const rate = { inputPerMTok: 1, outputPerMTok: 4 };
  const rates = { "openai/same": rate, "openai/other": rate };
  expect(attemptPrices({ model: "anthropic/same", harness: "claude-code" }, rates)).toEqual({});
  expect(attemptPrices({ model: "openai/same", harness: "codex" }, rates)).toEqual({
    priceTable: { same: rate },
  });
});
