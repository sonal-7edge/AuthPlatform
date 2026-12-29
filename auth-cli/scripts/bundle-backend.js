#!/usr/bin/env node
'use strict';

/*
 * Copies the auth API (backend-code/auth) into auth-cli/backend so it ships inside the
 * published CLI package. `auth deploy --with-backend` / `auth deploy-backend` scaffold this
 * copy next to the Cognito template and deploy it, so one CLI install provisions both stacks
 * and the two can never drift to incompatible versions.
 *
 * Layout mirrors what backend-code/auth/scripts/install.js drops into a host project:
 * the payload as-is, plus templates/ flattened onto the root (its package.json and
 * samconfig.toml are the deployable folder's own, not the npm package's).
 */

const fs = require('fs');
const path = require('path');

const SRC = path.resolve(__dirname, '..', '..', 'backend-code', 'auth');
const DEST = path.resolve(__dirname, '..', 'backend');

const PAYLOAD = ['handlers', 'lib', 'utils', 'template.yaml', '.env.example', 'README.md'];
const TEMPLATES = 'templates';
const SKIP = new Set(['node_modules', 'coverage', '.aws-sam', 'build', '__tests__', '.env']);

function copy(from, to) {
  const stat = fs.statSync(from);
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from)) {
      if (SKIP.has(entry)) continue;
      copy(path.join(from, entry), path.join(to, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
}

if (!fs.existsSync(SRC)) {
  // Building from a published tarball (no monorepo around it): keep whatever backend/ shipped.
  if (fs.existsSync(DEST)) process.exit(0);
  console.error(`bundle-backend: ${SRC} not found and no bundled backend/ present.`);
  process.exit(1);
}

fs.rmSync(DEST, { recursive: true, force: true });

for (const item of PAYLOAD) {
  const from = path.join(SRC, item);
  if (fs.existsSync(from)) copy(from, path.join(DEST, item));
}

const templates = path.join(SRC, TEMPLATES);
for (const entry of fs.readdirSync(templates)) {
  copy(path.join(templates, entry), path.join(DEST, entry));
}

console.log(`bundle-backend: copied ${path.relative(process.cwd(), SRC)} -> ${path.relative(process.cwd(), DEST)}`);
