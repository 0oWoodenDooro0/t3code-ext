#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MACHINE_LOCAL_PATH_RE = /['"`]\/(?:home|Users)\/[A-Za-z0-9._-]+\//;

async function collectJsFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectJsFiles(fullPath)));
    } else if (entry.isFile() && /\.(?:m?js)$/.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

async function main() {
  const errors = [];

  // 1. Validate install.sh syntax
  execFileSync('bash', ['-n', path.join(ROOT_DIR, 'install.sh')], { stdio: 'inherit' });

  // 2. Syntax check & mechanical guardrail on src/ and test/
  for (const relDir of ['src', 'test']) {
    const files = await collectJsFiles(path.join(ROOT_DIR, relDir));
    for (const file of files) {
      execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
      const content = await fs.readFile(file, 'utf8');
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (MACHINE_LOCAL_PATH_RE.test(lines[i])) {
          errors.push(
            `${path.relative(ROOT_DIR, file)}:${i + 1}: hardcoded machine-local path is not allowed`,
          );
        }
      }
    }
  }

  if (errors.length > 0) {
    for (const err of errors) {
      process.stderr.write(`Error: ${err}\n`);
    }
    process.exitCode = 1;
    return;
  }

  // 3. Run unit & integration test suite
  execFileSync(process.execPath, ['--test'], { cwd: ROOT_DIR, stdio: 'inherit' });
}

await main();
