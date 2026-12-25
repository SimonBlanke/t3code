import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { saveVoiceReport, useStoredVoiceReport } from "~/speech/voiceReport";
import { CopyFailedDictation, CopyVoiceReport } from "./CopyVoiceReport";

const report = {
  startedAt: "2026-12-25T16:05:04.120Z",
  outcome: "failed",
  message: "Couldn’t reach the STT service.",
  facts: { "Request ID": "abc123" },
} as const;

function StoredMessage() {
  return <p>{useStoredVoiceReport()?.message}</p>;
}

it("offers this window's failure, whatever another window saves", async () => {
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  saveVoiceReport(report);
  await using _screen = await render(
    <>
      <CopyFailedDictation />
      <StoredMessage />
    </>,
  );
  const key = "t3code:voice-last-report:v1";
  localStorage.setItem(
    key,
    JSON.stringify({
      ...report,
      outcome: "transcribed",
      message: "From another window",
      facts: {},
    }),
  );
  window.dispatchEvent(new StorageEvent("storage", { key }));
  await expect.element(page.getByText("From another window")).toBeVisible();
  await page.getByRole("button", { name: "Copy report for an agent" }).click();
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(write.mock.calls[0]?.[0]).toContain("abc123");
  localStorage.removeItem(key);
});

it("copies the report in one click", async () => {
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  await using _screen = await render(<CopyVoiceReport report={report} variant="button" />);
  await page.getByRole("button", { name: "Copy report for an agent" }).click();
  await expect.element(page.getByRole("button", { name: "Report copied" })).toBeVisible();
  expect(write.mock.calls[0]?.[0]).toContain("abc123");
});

it("shows the selected text when every way to the clipboard fails", async () => {
  using _write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValue(new DOMException("blocked", "NotAllowedError"));
  using _command = vi.spyOn(document, "execCommand").mockReturnValue(false);
  await using _screen = await render(<CopyVoiceReport report={report} variant="icon" />);
  await page.getByRole("button", { name: "Copy report for an agent" }).click();
  const text = page.getByRole("textbox", { name: "Dictation report" });
  await expect.element(text).toBeVisible();
  const field = text.element() as HTMLTextAreaElement;
  expect(field.value).toContain("abc123");
  await vi.waitFor(() =>
    expect(field.selectionEnd - field.selectionStart).toBe(field.value.length),
  );
});
