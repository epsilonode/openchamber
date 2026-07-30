#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const scriptPath = path.join(__dirname, 'test-release-build.sh');
const args = process.argv.slice(2);

const bashCandidates = process.platform === 'win32'
  ? ['bash.exe', 'bash']
  : ['bash'];

const trySpawn = (command) => new Promise((resolve) => {
  const child = spawn(command, [scriptPath, ...args], {
    stdio: 'inherit',
    shell: false,
  });

  child.once('error', (error) => {
    if (error && error.code === 'ENOENT') {
      resolve(false);
      return;
    }
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });

  child.once('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
});

let started = false;
for (const candidate of bashCandidates) {
  // eslint-disable-next-line no-await-in-loop
  const ok = await trySpawn(candidate);
  if (ok !== false) {
    started = true;
    break;
  }
}

if (!started) {
  const installHint = process.platform === 'win32'
    ? 'Install Git Bash/WSL or run the underlying release steps manually.'
    : 'Install bash and retry.';
  console.error(`Unable to locate bash to run ${scriptPath}. ${installHint}`);
  process.exit(1);
}
