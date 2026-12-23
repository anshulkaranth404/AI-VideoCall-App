import { describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '../src/tools/ToolRegistry.js';
import type { AgentToolModule } from '../src/tools/types.js';

describe('MOD REQ-2: Modular ToolRegistry (pure data execution)', () => {

  it('REQ-2: registers modules, exports Gemini FunctionDeclarations, exposes instruction hints, and handles unregister/dispose', async () => {
    const disposeMock = vi.fn(async () => undefined);
    const registry = new ToolRegistry({ defaultTimeoutMs: 5000 });

    const mod: AgentToolModule = {
      id: 'catalog',
      name: 'Catalog Tools',
      instructionsHint: 'Use catalog tools when products are discussed.',
      getTools: () => [
        {
          name: 'catalog__get_item',
          displayName: 'Get Catalog Item',
          description: 'Fetches a catalog item by SKU',
          source: 'builtin',
          parametersJsonSchema: {
            type: 'object',
            properties: {
              sku: { type: 'string', description: 'Product SKU' },
            },
            required: ['sku'],
          },
          execute: async (args) => ({
            ok: true,
            data: { sku: args.sku, title: 'Ergonomic Desk' },
          }),
        },
      ],
      dispose: disposeMock,
    };

    registry.registerModule(mod);
    expect(registry.listTools()).toHaveLength(1);
    expect(registry.getInstructionHints()).toEqual([
      'Use catalog tools when products are discussed.',
    ]);

    const decls = registry.getGeminiFunctionDeclarations();
    expect(decls).toEqual([
      {
        name: 'catalog__get_item',
        description: 'Fetches a catalog item by SKU',
        behavior: 'NON_BLOCKING',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            sku: { type: 'string', description: 'Product SKU' },
          },
          required: ['sku'],
        },
      },
    ]);

    registry.unregisterModule('catalog');
    expect(registry.listTools()).toHaveLength(0);
    expect(registry.getInstructionHints()).toEqual([]);

    registry.registerModule(mod);
    await registry.dispose();
    expect(disposeMock).toHaveBeenCalledTimes(1);
    expect(registry.listTools()).toHaveLength(0);
  });

  it('REQ-2: executes tools safely, catches errors, enforces timeout/abort, and returns pure tool outputs without autoDisplay', async () => {
    const registry = new ToolRegistry({ defaultTimeoutMs: 50 });

    registry.registerModule({
      id: 'ops',
      name: 'Ops Module',
      getTools: () => [
        {
          name: 'get_record',
          displayName: 'Get Record',
          description: 'Gets a record',
          source: 'mcp',
          serverId: 'ops',
          parametersJsonSchema: { type: 'object', properties: { id: { type: 'string' } } },
          execute: async (args) => ({
            ok: true,
            data: { id: args.id, title: `Record ${String(args.id)}`, priority: 'High' },
          }),
        },
        {
          name: 'throwing_tool',
          displayName: 'Throwing Tool',
          description: 'Throws',
          source: 'builtin',
          parametersJsonSchema: { type: 'object', properties: {} },
          execute: async () => {
            throw new Error('boom');
          },
        },
        {
          name: 'slow_tool',
          displayName: 'Slow Tool',
          description: 'Exceeds timeout',
          source: 'builtin',
          parametersJsonSchema: { type: 'object', properties: {} },
          execute: async (_args, ctx) =>
            new Promise((resolve, reject) => {
              const t = setTimeout(() => resolve({ ok: true, data: 'late' }), 500);
              ctx.signal.addEventListener('abort', () => {
                clearTimeout(t);
                reject(new Error('Tool aborted'));
              });
            }),
        },
      ],
    });

    const missingRes = await registry.executeTool('nonexistent', {});
    expect(missingRes.ok).toBe(false);
    expect(missingRes.error).toMatch(/unknown tool/i);

    const errRes = await registry.executeTool('throwing_tool', {});
    expect(errRes).toEqual({ ok: false, error: 'boom' });

    const timeoutRes = await registry.executeTool('slow_tool', {});
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.error).toMatch(/timed out|aborted/i);

    const okRes = await registry.executeTool('get_record', { id: 'REC-7' });
    expect(okRes).toEqual({
      ok: true,
      data: { id: 'REC-7', title: 'Record REC-7', priority: 'High' },
    });
  });
});
