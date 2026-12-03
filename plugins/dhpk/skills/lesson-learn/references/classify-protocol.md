# Classification Protocol

## Batching

1. Group **Signal Candidates** in `candidates.jsonl` by session, then split the
   sessions into at most 8 batches of similar size. Keep a session inside one
   batch so its context stays together.
2. Give each batch to one fast read-only sub-agent (on Claude Code: `Explore`
   or a general-purpose agent with the small model and low effort). The brief
   contains only: the batch file path, [`categories.md`](categories.md), and the
   output schema below. Do not paste Signal Candidates into the brief.
3. Each batch returns JSON lines:
   `{sessionId, ts, category, confidence: high|low, summary, evidence}` where
   `evidence` is the redacted excerpt it relied on.

   In single-session mode, skip batching when the session's Signal Candidates
   are small enough to classify directly.

## Verification

Collect every `confidence: low` row and every cluster whose rows disagree on
category. Send them, with their session ids, to one stronger verifier
(on Claude Code: a general-purpose agent with the mid-tier model). The
verifier may open the original transcript lines for those sessions only. Its
category wins.

## Clustering, Repo Evidence, and Ranking

- Cluster rows that describe the same underlying pattern, even across
  projects.
- Merge **Repo Audit** findings (missing/unwired guardrails, `Repeat-mistake rules`
  escalations or drops) and **git history** signals (reverts, repeated rework)
  into the matching clusters, tagged with `source: repo-audit` or `source: git`.
- In window mode, count distinct sessions plus distinct repo/git evidence items
  toward the `>= 2` independent-evidence threshold for promoting a **Proposal**;
  a pattern seen in only one session with no corroborating repo/git evidence
  stays an **Observation**.
- Score = rows × distinct evidence sources × cost, where cost is 3 when the
  user redid work or reverted, 2 when the agent lost a turn, otherwise 1.

## Privacy

Excerpts are already redacted by the extractor. Before writing the report,
also replace absolute paths outside the current repository with
`<path>` and drop any excerpt that still looks like a credential.
