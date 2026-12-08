import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const targetDir = join(homedir(), '.gemini', 'config', 'plugins', 'usage-dashboard');

mkdirSync(targetDir, { recursive: true });

for (const rel of ['plugin.json', 'README.md', 'assets', 'sidecars']) {
  const src = join(__dirname, rel);
  const dst = join(targetDir, rel);
  if (!existsSync(src)) continue;
  cpSync(src, dst, { recursive: true, force: true });
}

console.log(`Installed usage-dashboard plugin to: ${targetDir}`);
