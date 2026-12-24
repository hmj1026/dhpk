#!/usr/bin/env node
'use strict';

// ADR-0045: status, uninstall and recover over each old cursor project sync.

const { run } = require('./_lib/tinytest');
const { defineStateTests } = require('./_lib/retired-sync-installs');

defineStateTests('cursor');

run('retired-sync-states-cursor');
