# Judge each read operand, not the whole command shape

Status: accepted; partially superseded by [ADR 0054](0054-enforce-agent-safety-below-the-host-not-by-parsing-commands.md) (no further parser expansion)

## Context

From 2026-11-01 to 2026-12-11 the Bash guard libraries took more than 200
commits, most of them fixes for one command shape each. Four issues triaged on 2026-12-11
(#1897, #1900, #1901, #1902) were re-run on develop `70f1b8c7` and show why
the fixes do not converge:

- The guard proves a read safe and still blocks it.
  `cat docs/adr/0046*.md | grep -n shape | head -3` is blocked, and the block
  message lists the `validated literal paths` that the guard itself expanded
  and checked. [ADR 0046](0046-allowlist-command-shapes-for-guard-false-positives.md)
  binds the allow path to the grammar of the whole command, so a second pipe
  stage, a Reader outside its list (`sed -n`), or a glob outside the working
  directory returns to the general analysis.
- The guard reads a quoted here-document body as shell. Bash does no expansion
  in a `<<'EOF'` body. The credential lexer counts `$(` or a backtick in that
  body as a substitution, and the Git Gate walks the body as shell text unless
  the consumer is one of a few passive data sinks (`cat`, `tee`, `git commit`,
  and some `gh` and `glab` subcommands). A `python3` body that holds an
  unpaired backtick or `$(` blocks even in the exact ADR 0046 shape, and a
  runner argument (`python3 - "$L" <<'EOF'`) leaves the shape.
- Review-constructed shapes keep arriving. #1897 came from the fifth security
  review round of #1892, although
  [ADR 0037](0037-pre-exec-guards-judge-command-text-only.md) accepts a bypass
  report only with a command from a real session.

The common cause is the unit of the verdict. The guard imitates bash for the
whole command text and blocks what it cannot parse. Bash has no bounded set of
command shapes, so each fix covers one more shape and the next session writes
another.

## Decision

The safety fact of a read belongs to the read operand. The guard proves that
fact for each operand and lets the rest of the command go through the
unchanged analysis.

1. **Glob operand.** A glob operand of any Reader is replaced by its validated
   literal paths before the analysis judges the command. The operand must be a
   direct, non-relocated literal shell glob, the same condition that the
   block-message detail of ADR 0046 uses. Validation keeps the ADR 0046
   bounds: at most 256 matches and 300 ms for the command, and every match is
   a regular non-symlink file that is not a Protected Path. For a relative
   operand every match is inside the working directory. For an absolute
   operand every match is inside the literal directory prefix of the operand.
   The number of pipe stages, the segment separators, and the Reader's own
   options do not matter to this proof; the analysis judges them in the
   expanded command as it does today.
2. **No proof, no change.** An operand that fails validation keeps today's
   block and message. Variable and command-substitution targets are not
   expanded. Git pathspecs, `dd` `if=` operands, and directory-relocated
   Readers are not expanded.
3. **Quoted here-document.** One classification of the here-document consumer
   serves both the credential lexer and the Git Gate. A body with a quoted
   delimiter whose consumer is `python3`, `python`, or `node` is an inline
   code string: neither scanner reads it as shell, and it gets the code-string
   checks of a `-c` or `-e` payload. This holds with runner arguments and
   with other segments in the command; the analysis judges those arguments
   and segments as it does today. A body fed to a shell, a body with an
   unquoted delimiter, and a body inside a command substitution keep today's
   analysis.
4. **Commit target.** The Git Gate predicts no further commit-target shapes
   from the command text. A report of a mismatch between the predicted and the
   real repository is triaged by ADR 0037: it needs the command from a real
   session.
5. **New false blocks.** A false block is fixed with an operand rule of this
   kind or in the Reader's option table. A fix that allows one more exact
   whole-command grammar is not accepted.

The glob-read shape and the runner here-document shape of ADR 0046 are removed
once rules 1 and 3 allow every row those shapes allow. The cd-listing shape of
ADR 0046 stays.

## Considered Options

- Add more exact shapes to ADR 0046 (more Readers, more tail stages, runner
  arguments). Rejected: each shape needs its own grammar and proof, and the
  2026-12-10 evidence on #1665 shows agents abandon the read instead of
  finding the accepted shape.
- Relax the general parser and add deny rules, the option ADR 0046 rejected.
  Still rejected. This decision adds no deny rule: an operand is replaced only
  after a positive proof, and the expanded literal command must still pass the
  unchanged analysis.
- Replace the hand-written scanners with a real shell parser. Not chosen now:
  it does not change the unit of the verdict, and the same shapes would block.

## Consequences

- The verdict of a glob read depends on the files that exist when the hook
  runs. That is already true for the glob-read shape and for recursive reads
  ([ADR 0032](0032-allow-recursive-reads-when-roots-hold-no-protected-paths.md)).
- An absolute glob outside the working directory can pass. The proof for it is
  the same file validation, rooted at the operand's literal directory.
- Runner bodies with arguments or neighbours are no longer walked for git
  text. That content is interpreter code, which ADR 0037 already places
  outside the Text Guard Scope; the code-string checks still apply.
- Reviews of these changes check regressions and false blocks, as ADR 0037
  states. Every row that is blocked on develop for a reason other than the
  glob or the quoted runner body must stay blocked.
- #1897 is closed as `wontfix` by rule 4.
