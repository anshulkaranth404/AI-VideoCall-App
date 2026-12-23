import * as mediasoup from 'mediasoup';
import type { types as mediasoupTypes } from 'mediasoup';
import type { AppConfig } from '../config/env.js';
import {
  createComponentLogger,
  createSilentLogger,
  type AppLogger,
} from '../logging/logger.js';

export type WorkerFactory = (
  settings?: mediasoupTypes.WorkerSettings,
) => Promise<mediasoupTypes.Worker>;

/**
 * Manages a pool of MediaSoup C++ workers (one per core up to configured cap),
 * assigning routers round-robin and respawning workers on unexpected exits.
 */
export class WorkerPool {
  private readonly workers: mediasoupTypes.Worker[] = [];
  private readonly log: AppLogger;
  private nextIndex = 0;
  private closing = false;

  constructor(
    private readonly config: AppConfig,
    private readonly workerFactory: WorkerFactory = mediasoup.createWorker,
    logger: AppLogger = createSilentLogger(),
  ) {
    this.log = createComponentLogger(logger, 'mediasoup.worker-pool');
  }

  get size(): number {
    return this.workers.length;
  }

  async init(): Promise<void> {
    if (this.workers.length > 0) return;
    this.closing = false;
    this.log.info(
      {
        workerCount: this.config.MEDIASOUP_WORKERS,
        rtcMinPort: this.config.MEDIASOUP_MIN_PORT,
        rtcMaxPort: this.config.MEDIASOUP_MAX_PORT,
      },
      'Initializing MediaSoup worker pool',
    );
    const tasks = Array.from({ length: this.config.MEDIASOUP_WORKERS }, (_, idx) =>
      this.spawnWorker(idx),
    );
    await Promise.all(tasks);
  }

  getNextWorker(): mediasoupTypes.Worker {
    if (this.workers.length === 0) {
      throw new Error('WorkerPool has no active workers; call init() first.');
    }
    const worker = this.workers[this.nextIndex % this.workers.length];
    this.nextIndex = (this.nextIndex + 1) % this.workers.length;
    return worker;
  }

  async close(): Promise<void> {
    this.closing = true;
    const current = [...this.workers];
    this.workers.length = 0;
    this.log.info({ workerCount: current.length }, 'Closing MediaSoup worker pool');
    for (const worker of current) {
      if (!worker.closed) {
        worker.close();
      }
    }
  }

  private async spawnWorker(slotIndex: number): Promise<void> {
    const worker = await this.workerFactory({
      logLevel: 'warn',
      logTags: ['info', 'ice', 'dtls', 'rtp', 'srtp', 'rtcp'],
      rtcMinPort: this.config.MEDIASOUP_MIN_PORT,
      rtcMaxPort: this.config.MEDIASOUP_MAX_PORT,
    });

    this.log.info({ slotIndex, pid: worker.pid }, 'MediaSoup worker spawned');

    worker.on('died', (err) => {
      if (this.closing) return;
      this.log.error(
        { slotIndex, pid: worker.pid, err },
        'MediaSoup worker died unexpectedly; respawning',
      );
      const idx = this.workers.indexOf(worker);
      if (idx !== -1) {
        this.workers.splice(idx, 1);
      }
      void this.spawnWorker(slotIndex).catch((respawnErr) => {
        this.log.error(
          { slotIndex, err: respawnErr },
          'Failed to respawn MediaSoup worker',
        );
      });
    });

    this.workers.push(worker);
  }
}
