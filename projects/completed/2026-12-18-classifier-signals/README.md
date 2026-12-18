# Classifier Signals and Calibration

| Field | Value |
| --- | --- |
| Status | Complete |
| Owner | Integralist |
| Created | 2026-12-18 |

## Summary

Improve typed-task classification accuracy by passing multi-turn tool-failure
struggle counts and inline image attachment counts to the classifier, biasing
borderline guesses downward, and calibrating `frontier` with concrete examples.

## Documents

- [Specification and Behavioural Delta](./spec.md)
- [Living spec: Automatic Model Routing](../../../docs/specs/automatic-routing.md)
