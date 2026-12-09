scope: ci
note: Make validate-js-guardrails statically reject a top-level tests/*.test.js that does not require ./_lib/tinytest and call run('<suite>'), so a missing summary line is caught before the full test run.
