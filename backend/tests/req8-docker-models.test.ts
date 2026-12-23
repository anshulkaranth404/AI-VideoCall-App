import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('REQ-8: Backend multi-stage Dockerfile, docker-compose & model fetch script', () => {
  it('REQ-8: Dockerfile uses multi-stage node:20-slim, non-root user, port 3001, and healthcheck', async () => {
    const dockerfile = await fs.readFile(path.join(backendRoot, 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/FROM\s+node:20-slim\s+AS\s+builder/i);
    expect(dockerfile).toMatch(/FROM\s+node:20-slim\s+AS\s+runtime/i);
    expect(dockerfile).toContain('python3');
    expect(dockerfile).toContain('g++');
    expect(dockerfile).toContain('EXPOSE 3001');
    expect(dockerfile).toMatch(/USER\s+node/i);
    expect(dockerfile).toContain('HEALTHCHECK');
    expect(dockerfile).not.toContain('silero_vad');
  });

  it('REQ-8: docker-compose.yml maps signaling port, RTC UDP/TCP port range, and ANNOUNCED_IP', async () => {
    const compose = await fs.readFile(path.join(backendRoot, 'docker-compose.yml'), 'utf8');
    expect(compose).toContain('3001:3001');
    expect(compose).toContain('40000-40100:40000-40100/udp');
    expect(compose).toContain('40000-40100:40000-40100/tcp');
    expect(compose).toContain('ANNOUNCED_IP');
  });

  it('REQ-8: download-models.mjs provides model manifest and file size verification', async () => {
    const modPath = path.join(backendRoot, 'scripts', 'download-models.mjs');
    const mod = (await import(modPath)) as {
      getModelManifest: () => Array<{ name: string; url: string; dest: string; minBytes: number }>;
      verifyModelFile: (filePath: string, minBytes: number) => Promise<boolean>;
    };

    const manifest = mod.getModelManifest();
    expect(manifest.map((m) => m.name)).toEqual(['gtcrn']);
    expect(manifest[0].url).toContain('gtcrn_simple.onnx');

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-vidcall-model-'));
    const tinyFile = path.join(tmpDir, 'tiny.onnx');
    await fs.writeFile(tinyFile, Buffer.alloc(10));
    expect(await mod.verifyModelFile(tinyFile, 1024)).toBe(false);

    const validFile = path.join(tmpDir, 'valid.onnx');
    await fs.writeFile(validFile, Buffer.alloc(2048));
    expect(await mod.verifyModelFile(validFile, 1024)).toBe(true);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
