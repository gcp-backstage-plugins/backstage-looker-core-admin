#!/usr/bin/env node
'use strict';
// `yarn openapi:generate` writes the OpenAPI description of the backend's REST API from the Zod contracts of
// `-common`; `yarn openapi:check` (also `check:generated:openapi`) fails when the committed file differs. Run through
// the Backstage CLI's Node transform.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const { generateOpenApi } = require(path.join(root, 'plugins/looker-core-admin-common/src/contracts/openapi'));
const target = path.join(root, 'plugins/looker-core-admin-backend/openapi.json');
const relative = path.relative(root, target);
const mode = process.argv[2];

if (mode === 'generate') {
  fs.writeFileSync(target, generateOpenApi());
  process.stdout.write(`openapi: wrote ${relative}\n`);
} else if (mode === 'check') {
  if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== generateOpenApi()) {
    process.stderr.write(`openapi:check failed: ${relative} is missing or stale; run \`yarn openapi:generate\` and commit it\n`);
    process.exit(1);
  }
  process.stdout.write(`openapi:check: ${relative} is up to date\n`);
} else {
  process.stderr.write('usage: openapi.cjs <generate|check>\n');
  process.exit(64);
}
