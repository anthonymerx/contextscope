import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

for (const [name, agent, collapse] of [["claude-code", "Claude Code", "compaction recorded"], ["codex", "Codex", "unknown"]]) {
  test(`drop ${agent} transcript offline and return to intake`, async ({ page, context }) => {
    await page.goto("./");
    await expect(page.locator("#pick-file-btn")).toBeVisible();
    await context.setOffline(true);
    const text = readFileSync(`examples/sessions/${name}.jsonl`, "utf8");
    await page.locator("#dropzone").evaluate((el, data) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([data], "session.jsonl"));
      el.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: transfer }));
    }, text);
    await expect(page.getByRole("heading", { name: agent + " reported session usage" })).toBeFocused();
    await expect(page.locator("#session-rows tbody tr")).toHaveCount(3);
    await expect(page.locator("#session-rows")).toContainText(collapse!);
    await expect(page.locator("#session-report")).not.toContainText("Synthetic transcript content");
    await page.locator("#new-session-btn").click();
    await expect(page.locator("#pick-file-btn")).toBeFocused();
    await expect(page.locator("#session-report")).toBeHidden();
  });
}
