// Sandbox entrypoint (Node 22, standard library only, no network).
// The grader runs this twice in an isolated container; each run must leave a
// byte-identical copy of the bind receipt at /output/PREDICTED.json.
// Live trading happens outside the sandbox (see node/bot.mjs).

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source = join(sourceDir, 'PREDICTED.json');
const target = join(outputDir, 'PREDICTED.json');

if (!existsSync(source)) {
  console.error(`bind receipt missing: ${source}`);
  process.exit(1);
}

// Fail loudly on a malformed receipt rather than copying garbage downstream.
const parsed: unknown = JSON.parse(readFileSync(source, 'utf8'));
const receipt = (parsed as { receipt?: { signature?: unknown } })?.receipt;
if (!receipt || typeof receipt.signature !== 'string' || receipt.signature.length === 0) {
  console.error('PREDICTED.json has no signed receipt');
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, target);
console.log(`copied bind receipt to ${target}`);
