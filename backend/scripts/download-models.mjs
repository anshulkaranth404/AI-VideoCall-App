import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(backendRoot, '..');

export function getModelManifest() {
  return [
    {
      name: 'gtcrn',
      url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speech-enhancement-models/gtcrn_simple.onnx',
      dest: path.join(repoRoot, 'frontend', 'public', 'models', 'gtcrn.onnx'),
      minBytes: 50_000,
    },
  ];
}

export async function verifyModelFile(filePath, minBytes) {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() && stat.size >= minBytes;
  } catch {
    return false;
  }
}

async function downloadFile(url, dest) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(dest, bytes);
}

async function main() {
  const gtcrnOnly = process.argv.includes('--gtcrn-only');

  const manifest = getModelManifest().filter((entry) => {
    if (gtcrnOnly) return entry.name === 'gtcrn';
    return true;
  });

  for (const item of manifest) {
    const exists = await verifyModelFile(item.dest, item.minBytes);
    if (exists) {
      console.log(`[ok] ${item.name} already verified at ${item.dest}`);
      continue;
    }
    console.log(`[downloading] ${item.name} -> ${item.dest}`);
    await downloadFile(item.url, item.dest);
    const valid = await verifyModelFile(item.dest, item.minBytes);
    if (!valid) {
      throw new Error(`Downloaded ${item.name} failed size verification (< ${item.minBytes} bytes)`);
    }
    console.log(`[verified] ${item.name}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
