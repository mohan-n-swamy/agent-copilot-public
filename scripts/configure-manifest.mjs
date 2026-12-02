#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';

const manifestPath = path.resolve('src/extension/manifest.json');
const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const customHost = process.env.HELPDESK_ORIGIN;
if (customHost && !m.host_permissions.includes(`${customHost}/*`)) {
  m.host_permissions.push(`${customHost}/*`);
  m.content_scripts[0].matches.push(`${customHost}/*`);
  fs.writeFileSync(manifestPath, JSON.stringify(m, null, 2) + '\n');
  console.log(`Added ${customHost}/* to src/extension/manifest.json`);
} else {
  console.log('Manifest verified:', m.host_permissions.join(', '));
}
