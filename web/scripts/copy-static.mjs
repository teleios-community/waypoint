// Copies the files in public/ (HTML, CSS, images) next to the compiled browser scripts.
// Usage: node scripts/copy-static.mjs <output directory>
import { cpSync, mkdirSync } from 'node:fs';
import process from 'node:process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(root, process.argv[2] ?? 'dist/public');
mkdirSync(out, { recursive: true });
cpSync(join(root, 'public'), out, { recursive: true });
