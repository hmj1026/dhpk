#!/usr/bin/env node
'use strict';

// ADR-0045: status, uninstall and recover over each old codex-sync install.

const { run } = require('./_lib/tinytest');
const { defineStateTests } = require('./_lib/retired-sync-installs');

defineStateTests('codex-sync');

run('retired-sync-states-codex');
