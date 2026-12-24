# e2e-runner — Playwright traps

| Trigger | Action | Non-apply |
|---|---|---|
| A selector ignores how users identify a control. | Prefer `getByRole` with an accessible name or `getByLabel`, then other user-visible text. | Use `data-testid` when no accessible name exists and visible text cannot identify the control. |
| `boundingBox()` has no `.top`: it returns `{x, y, width, height}` (unlike DOM `getBoundingClientRect()`). `boundingBox()?.top` is always `undefined`, and a `?? 0` fallback silently masks this — you read `0` and never notice. | Use `.y` for the top offset. | `boundingBox().y` already used |
| Double-counted iframe offset: for an element inside an `iframe`, Playwright's `boundingBox()` coordinates are already relative to the main viewport — the frame offset is already included. Adding the frame offset again double-counts it. | Use the coordinates as returned; do not add the frame's own offset a second time. | — |
| Auto-scroll pollutes "before click" measurements: Playwright's click-actionability checks include an auto-scroll that can move the page before the click executes. A "before click" `scrollY` measurement taken without accounting for this auto-scroll is polluted — the page already scrolled. | Capture `scrollY` after any auto-scroll settles (e.g. after the locator resolves as actionable), or scroll explicitly and measure from that known state. | — |
| A click can raise a native dialog (`window.confirm()`, `alert()`, `prompt()`), common on delete, clear, discard and void actions. | With no dialog listener, Playwright dismisses the dialog. `confirm()` then returns `false`, and the action is cancelled with no error. A listener that neither accepts nor dismisses the dialog makes the click hang until its timeout. Before each click, register `page.once('dialog', d => d.accept())` (or `d.dismiss()` per intent). Then assert the outcome of the action. With the `playwright-cli` skill, use `dialog-accept` / `dialog-dismiss`. | dialog handler already registered with `page.once` before the click |

## Diagnostic ordering

When a measurement looks anomalous — an unexpected scroll position, timing, or coordinate value — first rule out the test harness's own effects (Playwright auto-scroll, auto-wait, retry) before hypothesizing that the anomaly reflects browser-internal or application behavior. The harness's own actionability machinery is a more likely and cheaper explanation than a genuine app bug, and ruling it out first avoids chasing a phantom root cause.
