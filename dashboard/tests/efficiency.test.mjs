import assert from "node:assert/strict";
import { build } from "esbuild";

const result = await build({
  entryPoints: ["src/lib/efficiency.ts"], bundle: true, write: false, format: "esm",
});
const { summarize } = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].contents).toString("base64"));

const first = { machine_id: "a", name: "PC", model: "opus", input_tokens: 10, cache_creation_tokens: 10, cache_read_tokens: 80, output_tokens: 10, cost_usd: 0.001 };
const second = { ...first, machine_id: "b", input_tokens: 90, cache_creation_tokens: 210, cache_read_tokens: 0, output_tokens: 90, cost_usd: 0.004 };
const summary = summarize([first, second]);
assert.equal(summary.total.reuse, 0.2);
assert.equal(summary.total.ratio, 1);
assert.equal(summary.total.perMillion, 10);
assert.equal(summary.total.writes, 220);
assert.equal(summary.machines.length, 2);
assert.equal(summary.models.length, 1);
assert.equal(summary.models[0].reuse, 0.2);
assert.equal(summary.machines.find(m => m.id === "a").reuse, 0.8);
console.log("Weighted efficiency and independent machine IDs passed.");

const zero = summarize([]).total;
assert.deepEqual([zero.reuse, zero.ratio, zero.perMillion], [null, null, null]);
assert.equal(summarize([{ ...first, output_tokens: 0 }]).total.ratio, null);
console.log("Undefined denominators passed.");
