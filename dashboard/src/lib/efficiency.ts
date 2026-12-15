export interface Usage {
  machine_id: string;
  name: string;
  model: string;
  input_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  cost_usd: number;
}

function aggregate(rows: Usage[], id = "", name = "") {
  let reads = 0, writes = 0, input = 0, output = 0, cost = 0;
  for (const row of rows) {
    reads += row.cache_read_tokens;
    writes += row.cache_creation_tokens;
    input += row.input_tokens;
    output += row.output_tokens;
    cost += row.cost_usd;
  }
  const inputs = reads + writes + input;
  const tokens = inputs + output;
  return {
    id, name, reads, writes, input, output, cost, tokens,
    reuse: inputs ? reads / inputs : null,
    ratio: output ? input / output : null,
    perMillion: tokens ? cost * 1_000_000 / tokens : null,
  };
}

export function summarize(rows: Usage[]) {
  function groupBy(key: "machine_id" | "model") {
    const groups = new Map<string, Usage[]>();
    for (const row of rows) {
      const group = groups.get(row[key]);
      if (group) group.push(row);
      else groups.set(row[key], [row]);
    }
    return Array.from(groups, ([id, group]) =>
      aggregate(group, id, key === "machine_id" ? group[0].name : id)
    ).sort((a, b) => b.cost - a.cost);
  }
  return { total: aggregate(rows), machines: groupBy("machine_id"), models: groupBy("model") };
}
