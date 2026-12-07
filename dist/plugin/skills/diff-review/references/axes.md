# Review Axes

Pass the base, head or captured working-tree diff, commit list, and any explicit scope or spec locator to each assigned reviewer. Review only that scope. Each finding includes severity, a file and line in the reviewed change when available, the violated requirement or rule, and its consequence.

## Standards

Dispatch the dhpk `code-reviewer` role. It owns project-standard discovery and
stack-specific trap sheets. In inline mode, load the installed `code-reviewer`
role instructions and follow its evidence procedure. Review source changes
against applicable project rules and cite each rule. When shell-written files
are in scope, supply the original Host tool records and applicable write
authorization; without either, the reviewer records `Shell-written files:
UNKNOWN` instead of inferring the mechanism or authority. Return findings in
the dispatch response and keep the workspace read-only even when the role
offers an artifact handoff. Keep a role or source-access failure visible as
`BLOCKED`.

## Spec

Assign a general-purpose sub-agent with a mid-tier model to locate, read, and check the originating specification. Pass an explicit GitHub issue or OpenSpec locator when supplied. Otherwise look for issue references in the reviewed commits and matching OpenSpec changes, including archived changes. Resolve ambiguous origins with the caller. Report `NOT_RUN` if no originating spec is found and `BLOCKED` if a known source or its complete comments cannot be read.

- **GitHub issue**. Read the full body and all comments. Use `gh issue view <number> --json comments --jq '.comments[].body'` for issue context and verify completeness using the paginated issue comments endpoint (`gh api --method GET --paginate repos/<owner>/<repo>/issues/<number>/comments`). An authoritative comment headed **Agent Brief** supersedes the issue body. Use the latest such brief if it explicitly supersedes earlier briefs, and ask for clarification if multiple briefs conflict without a clear successor. Use the other comments for clarifications and cite the controlling issue or comment.
- **OpenSpec change**. Read its proposal, applicable spec deltas and scenarios, and any design or tasks that define acceptance. Cite the requirement or scenario for each finding.

Trace requirements to changed behavior. Report omissions, partial or incorrect behavior, and scope creep, with evidence from both the spec and the reviewed code. Preserve any limits in the final report.
