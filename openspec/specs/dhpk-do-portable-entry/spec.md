# dhpk-do-portable-entry Specification

## Purpose

Record the distribution retirement of the former `dhpk-do` entry and the route
contract that its successor, `flow-guide` `route`, keeps.

## Requirements

### Requirement: Route targets are typed and ordered

Every route rule in `skills/flow-guide/references/route-table.json` SHALL keep
its ordered pattern and label and declare a target kind and stable ID. The route
parser SHALL keep the query tokens it does not consume in their original order.

#### Scenario: A retained rule matches

- **WHEN** a query matches a route rule
- **THEN** the first matching rule in table order supplies the typed target and no
  downstream entry is invoked by the route parser

### Requirement: Availability is observed, never assumed

`flow-guide` `route` SHALL report a target as available only from observed Host
evidence. Without an observation the availability is `not-configured`. An
unavailable or unobserved target SHALL NOT be replaced with another route.

#### Scenario: No observation is supplied

- **WHEN** `route --go` matches an implicit-eligible target and no availability
  is observed
- **THEN** the result keeps that target with `not-configured` availability and a
  `blocked` disposition; an explicit-only target gives `explicit-required`
  (`skill-invocation-policy`)

#### Scenario: The target is not available

- **WHEN** the observed Host does not list the matched target
- **THEN** the result reports that target as `unavailable` and names no other one

### Requirement: Retired stable ID do stays out of current distribution

The current distribution inventory SHALL retain stable ID `do` as retired in
0.53.0 with `flow-guide` route as its historical replacement. Generators and
resolvers SHALL NOT treat its prior surfaces, core status, or a remaining
source directory as current selection evidence, restore it as a compatibility
alias, or publish it in a current surface.

#### Scenario: Current publication follows the retired inventory row

- **WHEN** current inventory projections or consumer discovery are generated
- **THEN** stable ID `do` is absent, and any `flow-guide` route is selected only
  through its own current inventory declaration
