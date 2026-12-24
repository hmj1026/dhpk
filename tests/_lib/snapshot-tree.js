'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Recipe-free change detector for before/after comparisons: every entry's
// relative path, kind, and bytes (or link text), sorted. Unlike a tree digest it
// also notices an empty directory appearing or disappearing.
function snapshotTree(target) {
  const lines = [];
  const visit = (current, relative) => {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      lines.push(`link:${relative}:${fs.readlinkSync(current)}`);
    } else if (stat.isDirectory()) {
      lines.push(`dir:${relative}`);
      for (const name of fs.readdirSync(current).sort()) visit(path.join(current, name), `${relative}/${name}`);
    } else {
      lines.push(`file:${relative}:${fs.readFileSync(current).toString('base64')}`);
    }
  };
  visit(target, '.');
  return lines.join('\n');
}

module.exports = { snapshotTree };
