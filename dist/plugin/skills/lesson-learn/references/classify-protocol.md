# Classification protocol

## Batching

1. Group `candidates.jsonl` by session, then split the sessions into at most 8
   batches of similar size. Keep a session inside one batch so its context
   stays together.
2. Give each batch to one fast read-only sub-agent (on Claude Code: `Explore`
   or a general-purpose agent with the small model and low effort). The brief
   contains only: the batch file path, the categories file path, and the
   output schema below. Do not paste candidates into the brief.
3. Each batch returns JSON lines:
   `{sessionId, ts, category, confidence: high|low, summary, evidence}` where
   `evidence` is the redacted excerpt it relied on.

## Verification

Collect every `confidence: low` row and every cluster whose rows disagree on
category. Send them, with their session ids, to one stronger verifier
(on Claude Code: a general-purpose agent with the mid-tier model). The
verifier may open the original transcript lines for those sessions only. Its
category wins.

## Clustering and ranking

- Cluster rows that describe the same underlying pattern, even across
  projects.
- Score = rows × distinct sessions × cost, where cost is 3 when the user
  redid work or reverted, 2 when the agent lost a turn, otherwise 1.
- A cluster from one session is an observation, not a proposal.

## Privacy

Excerpts are already redacted by the extractor. Before writing the report,
also replace absolute paths outside the current repository with
`<path>` and drop any excerpt that still looks like a credential.
