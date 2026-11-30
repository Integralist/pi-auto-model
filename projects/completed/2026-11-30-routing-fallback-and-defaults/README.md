# Turn-1 Routing Fallback, Classifier Output Cap, and Exact Trivial Model ID

This README is the index for the project workspace. Keep it current as
artifacts are created, approved, run, or superseded. The artifacts
contain the source material; this file contains the navigation and current
state.

- **Status:** Complete
- **Owner:** Integralist
- **Created:** 2026-11-30
- **Updated:** 2026-11-30

## Summary

Fix three failure modes on fresh Auto sessions: correct the built-in `trivial`
model ID from `gpt-6-terra` to `gpt-6.1-terra`, raise the default classifier
output cap from `256` to `512` tokens so `low` reasoning does not exhaust the
cap, fall back to `moderate` (stepping down to `trivial`) when classification
fails on a fresh Auto session with no known physical pair, and surface the
underlying classifier or unavailable-tier reason in errors and fallback
warnings.

## Workflow status

Engineering-led change. Spec delta, implementation, and verification are
complete.

## Artifacts

| Artifact             | Purpose                                                        | Status   |
| -------------------- | -------------------------------------------------------------- | -------- |
| [spec.md](./spec.md) | Routing defaults, turn-1 fallback, and failure-reporting delta | Complete |

## Next action

None — ready to commit.

## References

- [Automatic Model Routing](../../../docs/specs/automatic-routing.md) — current
  automatic-routing contract.
- [Model state transitions](../../../docs/model-state.md) — state machine and
  fallback rules.
