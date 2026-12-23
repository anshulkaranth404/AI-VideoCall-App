import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { SignalingServer } from '../src/signaling/SignalingServer.js';
import { WorkerPool } from '../src/mediasoup/WorkerPool.js';
import { RoomRegistry } from '../src/mediasoup/RoomRegistry.js';

describe('Deployment Reverse Proxy Support', () => {
  const servers: SignalingServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('trusts X-Forwarded-Proto and X-Forwarded-For headers from reverse proxy', async () => {
    const config = loadConfig({});
    const fakeWorkerPool = {
      size: 1,
      init: async () => {},
      close: async () => {},
      getNextWorker: () => ({}) as never,
    } as unknown as WorkerPool;
    const fakeRoomRegistry = {
      getMetrics: () => ({ activeRooms: 0, totalPeers: 0, activeAiAgents: 0 }),
      closeAll: async () => {},
    } as unknown as RoomRegistry;

    const server = new SignalingServer({
      config,
      workerPool: fakeWorkerPool,
      roomRegistry: fakeRoomRegistry,
    });
    servers.push(server);

    const fastify = (server as unknown as { app: { inject: (opts: unknown) => Promise<{ statusCode: number }>; get: (path: string, handler: (req: { ip: string; protocol: string }) => unknown) => void } }).app;
    fastify.get('/__test-proxy', (req) => ({ ip: req.ip, protocol: req.protocol }));

    const res = await fastify.inject({
      method: 'GET',
      url: '/__test-proxy',
      headers: {
        'x-forwarded-for': '203.0.113.42',
        'x-forwarded-proto': 'https',
      },
    }) as unknown as { statusCode: number; json: () => { ip: string; protocol: string } };

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      ip: '203.0.113.42',
      protocol: 'https',
    });
  });
});
