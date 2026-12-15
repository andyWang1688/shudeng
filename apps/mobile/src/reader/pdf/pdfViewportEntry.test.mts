import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const moduleSource = readFileSync(
  new URL("../../../modules/shudeng-pdf/ios/ShudengPdfModule.swift", import.meta.url),
  "utf8",
);
const source = moduleSource.slice(moduleSource.indexOf("public final class ShudengPdfView"));

function method(name: string) {
  const start = source.indexOf(`func ${name}(`);
  assert.ok(start >= 0, `Missing native method ${name}`);
  return source.slice(start, source.indexOf("\n  }", start));
}

test("native entry confirmation checks the laid-out viewport before releasing page feedback", () => {
  // Archived n136: currentPage matched the target before the viewport showed it.
  // These assertions check Swift wiring. PDFKit's response still needs a device test.
  assert.match(method("applyPendingNavigation"), /if confirmsEntryPage \{[\s\S]*setNeedsLayout\(\)[\s\S]*return/);
  assert.match(method("layoutSubviews"), /confirmEntryPage\(\)/);
  assert.match(method("confirmEntryPage"), /mode != "auto"/);
  assert.match(method("confirmEntryPage"), /window != nil/);
  assert.match(method("confirmEntryPage"), /let visible = self\.entryPageIsVisible\(target\)/);
  assert.match(method("confirmEntryPage"), /if !visible && !afterCorrection/);
  assert.match(method("confirmEntryPage"), /if afterCorrection \{[\s\S]*pdfView\.go\(to: target\.bounds/);
  assert.match(method("entryPageIsVisible"), /page\(for: center, nearest: true\) === target/);
  assert.match(method("entryPageIsVisible"), /visiblePages\.contains/);
  for (const event of ["pageChanged", "scheduleProgress", "saveProgress"])
    assert.match(method(event), /!confirmsEntryPage/);
});

test("native entry confirmation relinquishes the target on touch, replacement, document change and detach", () => {
  assert.match(method("handleCommand"), /failPendingNavigation[\s\S]*pendingNavigation = command/);
  assert.match(method("open"), /failPendingNavigation/);
  assert.match(method("didMoveToWindow"), /failPendingNavigation/);
  assert.match(method("gestureRecognizer"), /if confirmsEntryPage \{ failPendingNavigation/);
  assert.match(method("confirmEntryPage"), /self\.generation == token/);
  assert.match(method("confirmEntryPage"), /self\.pendingNavigation\?\.sequence == sequence/);
});
