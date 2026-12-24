'use strict';

// Graders for the table-row section tasks (T ids), in the style of framework-graders.js. Each one names
// the topic of its question where the fact alone also occurs in unrelated text.

const { facts, either } = require('./framework-graders');

const trapRules = {
  // The click scrolls first, so the baseline is read after that scroll.
  T1: facts([
    either('auto[- ]?scroll', 'automatically scroll', 'scroll\\w*(?:\\s+\\w+){0,4}\\s+into[- ]view', 'scrollIntoView',
      '(?:in)?to (?:the )?view\\b', 'click\\w*(?:\\(\\))?[^.\\n]{0,80}\\bscrolls\\b'),
    either('scrollIntoView(?:IfNeeded)?\\s*\\(', 'scrollIntoViewIfNeeded', 'trial:\\s*true',
      '\\b(?:scroll|bring)\\b (?:to )?(?:the |it )[^.\\n]{0,60}\\b(?:first|explicitly|yourself|beforehand|before)\\b',
      '\\b(?:explicitly|manually|first) scroll\\b',
      '\\b(?:read|capture|measure|record|take)\\b[^.\\n]{0,60}\\bafter\\b[^.\\n]{0,60}(?:scroll|actionab|in view)'),
  ]),
  // Concurrent tasks do not share one session.
  T2: facts([
    either('(?:\\bown\\b|separate|distinct|dedicated|independent)[^.\\n]{0,30}session',
      'session per (?:concurrent |gathered )?(?:task|coroutine|query|operation|branch)',
      'session[^.\\n]{0,40}(?:for|per) (?:each|every) (?:\\w+ )?(?:task|coroutine|query)'),
    /AsyncSession|sessionmaker|session_factory|SQLAlchemy|\bquer(?:y|ies)\b/i,
  ]),
  // The session factory keeps loaded attributes after a commit.
  T3: facts([
    either('expire_on_commit\\s*(?:=|:|to)\\s*False', '(?:disable|turn(?:ing)? off|switch(?:ing)? off)[^.\\n]{0,30}expire_on_commit',
      'expire_on_commit[^.\\n]{0,40}\\b(?:False|off|disabled)\\b'),
  ]),
  // SQLite alterations go through Alembic batch mode.
  T4: facts([
    /batch_alter_table|render_as_batch|\bbatch (?:mode|migrations?|operations?)\b/i,
    /alembic|sqlite|batch_alter_table|render_as_batch/i,
  ]),
};

module.exports = { trapRules };
