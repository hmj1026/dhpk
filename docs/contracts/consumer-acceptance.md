# Consumer Acceptance Contract

Schemas, marker paths, size caps, and exit codes are owned by `scripts/release/consumer-gate.js`, `scripts/lib/marketplace-runtime-acceptance.js`, `manifests/marketplace-runtime-acceptance.json`, and the accepted specs under `openspec/specs/consumer-post-install-validation/` and `openspec/specs/consumer-evidence-normalization/`.

## Irreducible trust boundaries & non-goals

- **Structural vs runtime evidence:** static package integrity and live Host runtime execution are separate facts; an unavailable CLI or skipped runtime probe never becomes `PASS`.
- **Trust model:** the evidence normalizer validates structure, identity bindings, and bounds (`64 KiB`, schema v2); it does not cryptographically authenticate the external producer.
- **Non-gate separation:** research evaluators and benchmarks (e.g., worker-context benchmarks) are diagnostic evidence only and never act as installation or release gates.
- For unresolved Host-runtime follow-up disposition, see [host-runtime-followup-disposition.md](host-runtime-followup-disposition.md).
