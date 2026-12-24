scope: hooks
note: Removed the writer advisory hook on `PostToolUse(Agent|Task)`, which ran when a writer was launched and could report a dirty coordinator checkout as the result of that writer; check committed delivery with `verify-handoff.js --require-committed` (#2538).
