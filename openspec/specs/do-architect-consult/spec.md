# do-architect-consult Specification

## Purpose

Define the default tier of the `architect` role.

## Requirements

### Requirement: Architect default tier is fable/low

`agents/architect.md` frontmatter SHALL default to `model: fable` / `effort: low`, and `rules/model-economics.md`'s tier map SHALL reflect the new default with rationale. The configured-role override mechanism SHALL allow raising the tier per session, and reviewer-style up-only escalation guidance applies for high-risk architecture decisions.

#### Scenario: Default dispatch uses the new tier

- **WHEN** architect is dispatched with no override configured
- **THEN** the dispatch runs at fable/low and the tier map documents the default
