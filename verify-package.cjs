"use strict";
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = __dirname;
try {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'FILES.sha256.json'), 'utf8'));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files) || !manifest.files.length) throw Error('Invalid inventory.');
  const seen = new Set();
  for (const record of manifest.files) {
    if (typeof record.path !== 'string' || !/^[A-Za-z0-9_./-]+$/.test(record.path) ||
        record.path.split('/').some(part => !part || part === '.' || part === '..') || seen.has(record.path)) throw Error('Unsafe inventory path.');
    seen.add(record.path);
    const file = path.join(root, record.path);
    const bytes = fs.readFileSync(file);
    if (bytes.length !== record.bytes || crypto.createHash('sha256').update(bytes).digest('hex') !== record.sha256) {
      throw Error(`Changed file: ${record.path}`);
    }
  }
  console.log(`Package integrity: OK (${manifest.files.length} files).`);
  console.log('Checks listed source files only. Local setup caches and new files are not part of this inventory.');
  console.log('This checks consistency, not publisher identity or application behavior.');
} catch (error) { console.error(`Package integrity: FAILED. ${error.message}`); process.exitCode = 1; }
