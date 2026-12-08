import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { analyzeSession, looksLikeSession } from "../src/core/session.js";

const fixture = (name: string) => readFileSync(new URL(`../examples/sessions/${name}.jsonl`, import.meta.url), "utf8");
const claude = fixture("claude-code");
const codex = fixture("codex");

describe("reported agent sessions", () => {
  it("combines Claude input buckets, counts one API message per step and identifies compaction", () => {
    const report = analyzeSession(claude);
    expect(report.rows).toHaveLength(3);
    expect(report.rows[2]?.slice(3)).toEqual(["960", "0", "900", "20", "$0.003855", "compaction recorded"]);
    expect(report.totals).toEqual(["input 5180", "read 2000", "write 2900", "output 90", "token cost $0.013665", "with cache holding $0.010398"]);
    expect(JSON.stringify(report)).not.toContain("Synthetic transcript content");
    expect(analyzeSession(claude.replaceAll("10:02:", "13:02:").replace("compact_boundary", "other")).rows.at(-1)?.at(-1)).toBe("gap over 1h");
  });

  it("uses last Codex usage once per cumulative update and leaves unsupported explanations unknown", () => {
    expect(looksLikeSession(codex)).toBe(true);
    expect(looksLikeSession(claude)).toBe(true);
    const report = analyzeSession(codex);
    expect(report.rows).toHaveLength(3);
    expect(report.rows[2]?.at(-1)).toBe("unknown");
    expect(report.totals).toEqual(["input 6270", "read 2000", "write 3950", "output 90", "token cost $0.011615", "with cache holding $0.006865"]);
    expect(analyzeSession(codex.replaceAll("gpt-6.2-sol", "unknown-model")).totals.at(-1)).toBe("with cache holding n/a");
    const changed = codex.trim().split("\n");
    changed.splice(-1, 0, '{"type":"turn_context","payload":{"model":"gpt-6.2-astra"}}');
    expect(analyzeSession(changed.join("\n")).rows.at(-1)?.at(-1)).toBe("model changed");
  });

  it("prices 1h Claude writes and uses the latest usage for a repeated message", () => {
    const first = claude.split("\n")[0]!;
    const revised = first.replace('"output_tokens":30', '"output_tokens":90')
      .replace('"ephemeral_5m_input_tokens":2000', '"ephemeral_5m_input_tokens":1500')
      .replace('"ephemeral_1h_input_tokens":0', '"ephemeral_1h_input_tokens":500');
    const result = analyzeSession(first + "\n" + revised);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.slice(6, 8)).toEqual(["90", "$0.010275"]);
  });

  it("imports nested directories and gzip through the installed CLI entry point", () => {
    const dir = mkdtempSync(join(tmpdir(), "contextscope-session-"));
    try {
      const cli = fileURLToPath(new URL("../dist/cli/index.js", import.meta.url));
      mkdirSync(join(dir, "nested"));
      writeFileSync(join(dir, "claude.jsonl"), claude);
      writeFileSync(join(dir, "nested", "codex.jsonl.gz"), gzipSync(codex));
      writeFileSync(join(dir, "ignored.txt"), "synthetic");
      const run = () => spawnSync(process.execPath, [cli, "session", dir], { encoding: "utf8" });
      const result = run();
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Claude Code reported usage | claude.jsonl");
      expect(result.stdout).toContain("Codex reported usage | nested/codex.jsonl.gz");
      expect(result.stdout).not.toContain("Synthetic transcript content");
      writeFileSync(join(dir, "broken.jsonl"), "{private snippet");
      const partial = run();
      expect(partial.status).toBe(1);
      expect(partial.stdout).toBe(result.stdout);
      expect(partial.stderr.trim()).toBe("broken.jsonl: Invalid JSONL record on line 1.");
    } finally { rmSync(dir, { recursive: true }); }
  });

  it("preserves unavailable counters and refuses malformed, mixed or ambiguous records", () => {
    expect(analyzeSession(codex.replaceAll('"cache_write_input_tokens"', '"omitted"')).totals).toContain("write n/a");
    expect(analyzeSession(codex.replaceAll('"cache_write_input_tokens"', '"omitted"')).totals).toContain("token cost n/a");
    expect(() => analyzeSession(codex + claude)).toThrow(/Mixed agent/);
    expect(() => analyzeSession(claude + claude.replaceAll("demo-claude", "another"))).toThrow(/Multiple session/);
    expect(() => analyzeSession(claude + '{private snippet')).toThrow(/^Invalid JSONL record on line 6\.$/);
    expect(() => analyzeSession(codex.replace('"cached_input_tokens":0', '"cached_input_tokens":10000'))).toThrow(/exceed/);
    expect(looksLikeSession(JSON.stringify({ messages: [{ role: "assistant", content: "hello" }] }))).toBe(false);
  });
});
