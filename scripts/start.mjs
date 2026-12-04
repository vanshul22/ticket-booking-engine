// `npm start`. Runs the compiled server when `npm run build` has been done. Otherwise it
// runs the TypeScript source, so a host that skips the build step still works.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('..', import.meta.url);
const compiled = new URL('dist/server.js', root);

if (existsSync(compiled)) {
  await import(compiled.href);
} else {
  console.warn('dist/ not found: running the TypeScript source. Run "npm run build" to start faster.');
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: fileURLToPath(root),
    stdio: 'inherit',
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('exit', (code) => process.exit(code ?? 1));
}
