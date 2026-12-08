import { isRecord } from "./json-utils.js";
import {
  ANTHROPIC_CACHE_WRITE_MULTIPLIER_1H, ANTHROPIC_CACHE_WRITE_MULTIPLIER_5M,
  lookupAnthropicModel, lookupOpenAiModel, normalizeModelId,
} from "./pricing.js";
import { readJson } from "./read-json.js";

type Count = number | null;
type Agent = "Claude Code" | "Codex";
type RecordObject = Record<string, unknown>;

interface Usage {
  input: Count;
  read: Count;
  write: Count;
  output: Count;
  longWrite: number;
}

interface Step extends Usage {
  line: number;
  model: string;
  timestamp: number;
  compacted: boolean;
}

interface Rates {
  input: number;
  read: number;
  write: number;
  longWrite: number;
  output: number;
  implicitWrites: boolean;
}

export interface SessionReport {
  agent: Agent;
  columns: string[];
  rows: string[][];
  totals: string[];
  prices: string[];
}

function obj(value: unknown): RecordObject {
  return isRecord(value) ? value : {};
}

function count(usage: RecordObject, key: string, line: number): Count {
  const n = usage[key];
  if (n == null) return null;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Invalid ${key} counter on line ${line}.`);
  }
  return n;
}

function sum(values: Count[]): Count {
  let total = 0;
  for (const value of values) {
    if (value === null) return null;
    total += value;
    if (!Number.isSafeInteger(total)) throw new Error("Token total exceeds the safe integer range.");
  }
  return total;
}

function modelId(value: unknown): string {
  return typeof value === "string" && /^[\w.@:/-]{1,160}$/.test(value) ? value : "unknown";
}

function agentOf(record: RecordObject): Agent | undefined {
  if (record.type === "session_meta" && typeof obj(record.payload).id === "string") return "Codex";
  if (record.type === "event_msg" && obj(record.payload).type === "token_count") return "Codex";
  if (record.type === "assistant" && isRecord(record.message) &&
      (record.message.role === "assistant" || typeof record.sessionId === "string")) return "Claude Code";
  return undefined;
}

/** A transcript may start with snapshots or hook events before the first usage record. */
export function looksLikeSession(text: string): boolean {
  if (text.trimStart()[0] !== "{") return false;
  for (const line of text.split("\n")) {
    if (!/"(?:session_meta|token_count|assistant)"[\s,}]/.test(line) ||
        !/"(?:sessionId|last_token_usage|session_meta|message)"\s*[:,}]/.test(line)) continue;
    try { if (agentOf(obj(JSON.parse(line)))) return true; } catch { /* An ordinary pretty-printed request can span lines. */ }
  }
  return false;
}

function claudeUsage(usage: RecordObject, line: number): Usage {
  const read = count(usage, "cache_read_input_tokens", line);
  const write = count(usage, "cache_creation_input_tokens", line);
  const ttl = obj(usage.cache_creation);
  const long = count(ttl, "ephemeral_1h_input_tokens", line);
  const short = count(ttl, "ephemeral_5m_input_tokens", line);
  if (write !== null && ((long ?? 0) > write || (short ?? 0) > write ||
      (long !== null && short !== null && long + short !== write))) {
    throw new Error(`Cache creation counters disagree on line ${line}.`);
  }
  return { input: sum([count(usage, "input_tokens", line), read, write]), read, write,
    longWrite: long ?? (write !== null && short !== null ? write - short : 0),
    output: count(usage, "output_tokens", line) };
}

// Session logs can identify newer models before the request simulator supports their configuration.
const sessionPrices: ReadonlyMap<string, [number, number, number]> = new Map([
  ["gpt-6.2-sol", [2, 0.1, 10]],
  ["gpt-6.1-sol", [2, 0.1, 10]],
  ["gpt-6.2-astra", [8, 0.4, 40]],
]);

function ratesFor(agent: Agent, model: string): Rates | undefined {
  if (agent === "Claude Code") {
    const data = lookupAnthropicModel(model);
    if (!data) return undefined;
    const input = data.inputPricePerMTok;
    return { input, read: input * data.cacheReadMultiplier, write: input * ANTHROPIC_CACHE_WRITE_MULTIPLIER_5M,
      longWrite: input * ANTHROPIC_CACHE_WRITE_MULTIPLIER_1H, output: data.outputPricePerMTok, implicitWrites: false };
  }
  const data = lookupOpenAiModel(model);
  const rates = sessionPrices.get(normalizeModelId(model));
  if (!data && !rates) return undefined;
  const [input, read, output] = data
    ? [data.inputPricePerMTok, data.cachedInputPricePerMTok, data.outputPricePerMTok] as const : rates!;
  const implicitWrites = data?.cacheStyle === "legacy";
  return { input, read, output, write: implicitWrites ? input : input * 1.25,
    longWrite: input * 2.5, implicitWrites };
}

function price(step: Step, rates: Rates | undefined, held: number): Count {
  if (!rates || step.input === null || step.output === null || step.read === null) return null;
  const write = step.write ?? (rates.implicitWrites ? 0 : null);
  if (write === null) return null;
  const read = Math.max(step.read, Math.min(held, step.input));
  // Reclassify ordinary input first, then short writes, then long writes.
  const remainingWrite = Math.min(write, step.input - read);
  const long = Math.min(step.longWrite, remainingWrite);
  return ((step.input - read - remainingWrite) * rates.input + read * rates.read +
    (remainingWrite - long) * rates.write + long * rates.longWrite + step.output * rates.output) / 1e6;
}

const money = (n: Count): string => n === null ? "n/a" : "$" + n.toFixed(6);
const digits = (n: Count): string => n === null ? "n/a" : String(n);

function report(agent: Agent, steps: Step[]): SessionReport {
  const rows: string[][] = [];
  const prices = new Set<string>();
  let prior: Step | undefined;
  let held = 0;
  let totalCost: Count = 0;
  let totalHeld: Count = 0;
  for (const step of steps) {
    const rates = ratesFor(agent, step.model);
    if (rates) prices.add(`${step.model} USD/MTok: input ${rates.input}, read ${Number(rates.read.toPrecision(8))}, write ${rates.write}, output ${rates.output}` +
      (agent === "Claude Code" ? `, 1h write ${rates.longWrite}` : ""));
    const changed = prior && step.model !== prior.model && step.model !== "unknown" && prior.model !== "unknown";
    let cause = "-";
    if (prior && prior.read !== null && prior.read > 0 && step.read !== null && step.read <= prior.read / 2) {
      if (step.compacted) cause = "compaction recorded";
      else if (changed) cause = "model changed";
      else if (agent === "Claude Code" && step.timestamp - prior.timestamp > 3600000) cause = "gap over 1h";
      else cause = "unknown";
    }
    if (prior?.model !== step.model || step.model === "unknown") held = 0;
    const cost = price(step, rates, 0);
    const hypothetical = price(step, rates, held);
    totalCost = totalCost === null || cost === null ? null : totalCost + cost;
    totalHeld = totalHeld === null || hypothetical === null ? null : totalHeld + hypothetical;
    rows.push([String(rows.length + 1), String(step.line), step.model, digits(step.input),
      digits(step.read), digits(step.write), digits(step.output), money(cost), cause]);
    held = step.input === null || step.read === null ? 0 :
      Math.max(Math.min(held, step.input), step.read + (step.write ?? 0));
    prior = step;
  }
  return { agent, columns: ["Step", "Line", "Model", "Input", "Read", "Write", "Output", "Cost", "Read collapse"],
    rows, prices: Array.from(prices), totals: [
      ...(["input", "read", "write", "output"] as const).map(key => `${key} ${digits(sum(steps.map(step => step[key])))}`),
      `token cost ${money(totalCost)}`, `with cache holding ${money(totalHeld)}`,
    ] };
}

/** Read counters and structural markers only. Reject mixed files before joining any rows. */
export function analyzeSession(text: string): SessionReport {
  const steps: Step[] = [];
  const messages = new Map<string, number>();
  let agent: Agent | undefined;
  let sessionId: string | undefined;
  let model = "unknown";
  let compacted = false;
  let previousTotal: string | undefined;
  let number = 0;
  for (const line of text.split("\n")) {
    number++;
    if (!line.trim()) continue;
    let raw: unknown;
    try { raw = readJson(line); } catch { throw new Error(`Invalid JSONL record on line ${number}.`); }
    if (!isRecord(raw)) throw new Error(`Expected a session record on line ${number}.`);
    const kind = agentOf(raw);
    if (kind && agent && kind !== agent) throw new Error("Mixed agent formats. Use one session per file.");
    agent ??= kind;
    const payload = obj(raw.payload);
    const id = raw.type === "session_meta" ? payload.id : raw.sessionId;
    if (typeof id === "string") {
      if (sessionId && id !== sessionId) throw new Error("Multiple session IDs. Use one session per file.");
      sessionId = id;
    }
    const timestamp = typeof raw.timestamp === "string" ? Date.parse(raw.timestamp) : NaN;
    if (raw.type === "compacted" || (raw.type === "system" && raw.subtype === "compact_boundary")
        || (raw.type === "event_msg" && payload.type === "context_compacted")) compacted = true;
    if (raw.type === "turn_context") model = modelId(payload.model);
    if (kind === "Claude Code") {
      const msg = obj(raw.message);
      if (msg.model === "<synthetic>") continue;
      const key = msg.id ?? raw.requestId;
      if (typeof key !== "string" || !key) throw new Error(`Missing assistant message ID on line ${number}.`);
      const u = claudeUsage(obj(msg.usage), number);
      const index = messages.get(key);
      if (index !== undefined) {
        if (msg.usage != null) Object.assign(steps[index]!, u);
        continue;
      }
      messages.set(key, steps.length);
      steps.push({ ...u, line: number, model: modelId(msg.model), timestamp, compacted });
      compacted = false;
    } else if (raw.type === "event_msg" && payload.type === "token_count" && payload.info != null) {
      const info = obj(payload.info);
      const usage = obj(info.last_token_usage);
      const total = obj(info.total_token_usage);
      const cumulative = count(total, "total_tokens", number);
      if (cumulative === null) throw new Error(`Missing cumulative usage on line ${number}.`);
      const fingerprint = JSON.stringify(["input_tokens", "cached_input_tokens", "cache_write_input_tokens",
        "output_tokens", "reasoning_output_tokens", "total_tokens"].map(k => count(total, k, number)));
      if (fingerprint === previousTotal) continue;
      previousTotal = fingerprint;
      const input = count(usage, "input_tokens", number);
      const read = count(usage, "cached_input_tokens", number);
      const write = count(usage, "cache_write_input_tokens", number);
      // Codex also emits a full-context marker. Its total is a window size,
      // while all the actual input and output counters are zero.
      if (info.model_context_window === cumulative && total.input_tokens === 0 &&
          total.output_tokens === 0 && input === 0 && usage.output_tokens === 0) continue;
      if (input !== null && (read ?? 0) + (write ?? 0) > input) {
        throw new Error(`Cache counters exceed input on line ${number}.`);
      }
      steps.push({ line: number, model, timestamp, compacted, input, read, write, longWrite: 0,
        output: count(usage, "output_tokens", number) });
      compacted = false;
    }
  }
  if (!agent || !steps.length) throw new Error("No Claude Code or Codex usage steps found in this file.");
  return report(agent, steps);
}
