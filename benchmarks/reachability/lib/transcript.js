'use strict';

function parseJsonLines(text) {
  return String(text || '').split('\n').filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

const emptyTrace = () => ({ calls: [], finalText: '', result: null });

module.exports = { parseJsonLines, emptyTrace };
