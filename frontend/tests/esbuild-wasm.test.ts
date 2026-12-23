import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);
const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function runNodeModuleScript<T>(script: string): Promise<T> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', script],
    { cwd: frontendRoot },
  );
  return JSON.parse(stdout) as T;
}

describe('Switch frontend esbuild to esbuild-wasm', () => {
  it('REQ-1: package.json overrides esbuild to esbuild-wasm and node_modules resolves to esbuild-wasm', async () => {
    const pkgRaw = await fs.readFile(path.join(frontendRoot, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as { overrides?: Record<string, string> };

    expect(pkg.overrides?.esbuild).toMatch(/^npm:esbuild-wasm@\^?0\.28\./);

    const installedRaw = await fs.readFile(
      path.join(frontendRoot, 'node_modules', 'esbuild', 'package.json'),
      'utf8',
    );
    const installed = JSON.parse(installedRaw) as { name?: string; version?: string };

    expect(installed.name).toBe('esbuild-wasm');
    expect(installed.version).toMatch(/^0\.28\./);
  });

  it('REQ-2: esbuild.transform and esbuild.build execute via WASM without spawning native binary', async () => {
    const result = await runNodeModuleScript<{ code: string; out: string }>([
      "import esbuild from 'esbuild';",
      "const t = await esbuild.transform('const value: number = 42;', { loader: 'ts' });",
      "const b = await esbuild.build({ stdin: { contents: 'export const answer: number = 42;', loader: 'ts' }, bundle: true, write: false, format: 'esm' });",
      "console.log(JSON.stringify({ code: t.code.trim(), out: b.outputFiles[0].text.trim() }));",
    ].join(' '));

    expect(result.code).toContain('const value = 42;');
    expect(result.out).toContain('42');
  }, 20_000);

  it('REQ-3: Vite loads vite.config.ts cleanly using esbuild-wasm', async () => {
    const result = await runNodeModuleScript<{ path: string; port?: number }>([
      "import { loadConfigFromFile } from 'vite';",
      "const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' });",
      "console.log(JSON.stringify({ path: loaded?.path ?? '', port: loaded?.config?.server?.port }));",
    ].join(' '));

    expect(result.path.replaceAll('\\', '/')).toMatch(/\/frontend\/vite\.config\.ts$/);
    expect(result.port).toBe(5173);
  }, 20_000);
});
