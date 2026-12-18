/**
 * A small reader for the Prometheus text exposition format, enough for the engine metrics of
 * llama-server, vLLM and SGLang: `name{label="v",...} value [timestamp]`, `#` lines ignored.
 * https://prometheus.io/docs/instrumenting/exposition_formats/
 */

export interface PromSample {
  name: string;
  labels: Record<string, string>;
  value: number;
}

const LINE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})?\s+(\S+)(\s+\S+)?$/;
const LABEL = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g;

export function parsePrometheus(text: string): PromSample[] {
  const out: PromSample[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = LINE.exec(line);
    if (!m) continue;
    const value = m[4] === "+Inf" ? Infinity : m[4] === "-Inf" ? -Infinity : Number(m[4]);
    if (Number.isNaN(value)) continue;
    const labels: Record<string, string> = {};
    if (m[3]) for (const l of m[3].matchAll(LABEL)) labels[l[1]!] = l[2]!.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c));
    out.push({ name: m[1]!, labels, value });
  }
  return out;
}

/** Sum of a metric over all its label sets (e.g. one per model_name); null when absent. */
export function sumMetric(samples: PromSample[], name: string): number | null {
  const hits = samples.filter((s) => s.name === name && Number.isFinite(s.value));
  return hits.length ? hits.reduce((a, s) => a + s.value, 0) : null;
}

/** Largest value of a metric over its label sets; null when absent. */
export function maxMetric(samples: PromSample[], name: string): number | null {
  const hits = samples.filter((s) => s.name === name && Number.isFinite(s.value));
  return hits.length ? Math.max(...hits.map((s) => s.value)) : null;
}

/** Distinct values of one label of a metric family (e.g. model_name). */
export function labelValues(samples: PromSample[], prefix: string, label: string): string[] {
  return [...new Set(samples.filter((s) => s.name.startsWith(prefix) && s.labels[label]).map((s) => s.labels[label]!))].sort();
}
