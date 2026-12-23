import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

export async function renameWithWindowsRetry(src: string, dest: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !RETRYABLE_FS_CODES.has(code) || attempt === 4) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
    }
  }
}

/**
 * Serializes reads and atomic temp-file writes for JSON-backed file stores
 * so concurrent mutations never corrupt data or lose updates.
 */
export class AtomicJsonFile<T> {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly filePath: string,
    private readonly createDefault: () => T,
  ) {}

  private enqueue<R>(fn: () => Promise<R>): Promise<R> {
    const next = this.queue.catch(() => undefined).then(fn);
    this.queue = next;
    return next;
  }

  async read(): Promise<T> {
    return this.enqueue(async () => this.readUnlocked());
  }

  async update<R>(mutator: (current: T) => { next: T; result: R } | Promise<{ next: T; result: R }>): Promise<R> {
    return this.enqueue(async () => {
      const current = await this.readUnlocked();
      const { next, result } = await mutator(current);
      await this.writeUnlocked(next);
      return result;
    });
  }

  private async readUnlocked(): Promise<T> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      return JSON.parse(raw) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return this.createDefault();
      }
      throw err;
    }
  }

  private async writeUnlocked(data: T): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${crypto.randomUUID()}.tmp`;
    const payload = JSON.stringify(data, null, 2);
    try {
      await fs.writeFile(tmpPath, payload, 'utf8');
      await renameWithWindowsRetry(tmpPath, this.filePath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }
}
