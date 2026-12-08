import { readdirSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { analyzeSession } from "../core/session.js";
import { visible } from "./ansi.js";
import { readInputFile } from "./read-input.js";

function* sessionFiles(path: string): Generator<string> {
  for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    const file = join(path, entry.name);
    if (entry.isDirectory()) yield* sessionFiles(file);
    else if (entry.isFile() && /\.jsonl(?:\.gz)?$/i.test(entry.name)) yield file;
  }
}

export function runSession(path: string): void {
  const directory = statSync(path).isDirectory();
  let found = false;
  let failed = false;
  for (const file of directory ? sessionFiles(path) : [path]) {
    found = true;
    const name = visible(directory ? relative(path, file) : basename(file)).replace(/[\r\n\t]/g, " ");
    try {
      const report = analyzeSession(readInputFile(file));
      const rows = [report.columns, ...report.rows];
      const widths = report.columns.map((_, i) => rows.reduce((w, row) => Math.max(w, row[i]!.length), 0));
      process.stdout.write([
        `${report.agent} reported usage | ${name}`,
        ...rows.map(row => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()),
        ...report.prices, report.totals.join(" | "),
        "Flat standard token prices; short writes assumed unless a longer lifetime is reported. See README for cache-holding assumptions.", "",
      ].join("\n") + "\n");
    } catch (error) {
      if (!directory) throw error;
      failed = true;
      process.stderr.write(`${name}: ${visible((error as Error).message)}\n`);
    }
  }
  if (!found) throw new Error("No .jsonl or .jsonl.gz files found.");
  if (failed) process.exitCode = 1;
}
