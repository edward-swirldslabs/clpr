---
area: <product>/<area>                       # e.g. clpr/pingpong
owner: <team>
defaults:                                     # every case in this file takes these; a field a case sets replaces its default
  roles: { … }
  routes: [ … ]
  requires: [ … ]
---
# <Area name> — test specification

## Description
What this area covers and what it deliberately does not (link the upstream suites that own the mechanics).

## Design
How the cases are exercised: the role pattern the area shares, isolation discipline (throwaway tokens, per-binding recipients), what a pass proves, and how results are verified (events, deltas, ledger queries).

## Cases

### <ID> — <title>

```yaml case
id: <ID>
title: "<title with {role} placeholders>"
roles:   { … }                               # omit to inherit file defaults
routes:  [ … ]                               # set routes: [] if the case never leaves the source chain but the file defaults declare legs
distinct: [ … ]
requires: [ … ]
varies:  [ … ]                               # omit ⇒ every default-sensitive axis (over-inclusion)
varyReason: "…"                              # required if varies is narrower than the default
buildsOn: [ <ID>, … ]                        # earlier cases of this file whose state the case uses, when it can't set it up itself
tags:    [ class:<happy|failure-ack|replay|burst|race|reject-sync|fault|stress|conformance>, … ]
status:  { lifecycle: <proposed|ready|implemented>, gaps: [], blockedBy: [], upstream: …, deferred: …, pin: … }
priority: <P1|P2|P3>
refs:    [ "#<issue>", "#<matrix>:<id>", "spec-<date>:<id>" ]
coveredBy: [ { case: <ID>, kind: <full|partial>, note: "…" } ]
```

**Asserts.** The observable outcomes: events, exact deltas, supply invariants. Name the *wrong* outcome the test must rule out.

**Rationale.** Why this case exists: the risk it retires, the bug it reproduces, why it is sensitive to the axes it is.

**Worked example.** One concrete binding, with inputs and the expected observations. (All three paragraphs name only the system's observable interface: no harness helpers, file paths, test names, internal class names, issue or PR numbers, or current status.)
