import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(moduleDir, 'server.mjs');
const manifestPath = path.join(moduleDir, 'mcp.json');

function startStdioClient() {
  const child = spawn(process.execPath, [serverPath], {
    cwd: moduleDir,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 1;

  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) {
        reject(new Error(msg.error.message || 'MCP error'));
      } else {
        resolve(msg.result);
      }
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  async function close() {
    rl.close();
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
  }

  return { request, notify, close };
}

test('REQ-8: mcp.json manifest declares stdio transport and instructionsHint without autoDisplayTools', async () => {
  const raw = await fs.readFile(manifestPath, 'utf8');
  const manifest = JSON.parse(raw);
  assert.equal(manifest.id, 'it_incidents');
  assert.equal(manifest.enabled, true);
  assert.equal(manifest.transport, 'stdio');
  assert.equal(manifest.command, 'node');
  assert.deepEqual(manifest.args, ['./server.mjs']);
  assert.equal(manifest.autoDisplayTools, undefined);
  assert.ok(typeof manifest.instructionsHint === 'string' && manifest.instructionsHint.length > 20);
});

test('REQ-8: stdio MCP server responds to initialize, tools/list, list_incidents, search_incidents, and pure get_incident without _artifact', async () => {
  const client = startStdioClient();
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(init.serverInfo.name, 'it-incidents-mcp');
    assert.ok(init.capabilities.tools);
    client.notify('notifications/initialized', {});

    const toolsRes = await client.request('tools/list', {});
    const toolNames = toolsRes.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ['get_incident', 'list_incidents', 'search_incidents']);

    const listRes = await client.request('tools/call', {
      name: 'list_incidents',
      arguments: { severity: 'SEV-1' },
    });
    assert.ok(!listRes.isError);
    const listData = JSON.parse(listRes.content[0].text);
    assert.ok(listData.count >= 1);
    assert.ok(listData.incidents.every((inc) => inc.severity === 'SEV-1'));

    const searchRes = await client.request('tools/call', {
      name: 'search_incidents',
      arguments: { query: 'connection pool exhaustion' },
    });
    assert.ok(!searchRes.isError);
    const searchData = JSON.parse(searchRes.content[0].text);
    assert.ok(searchData.matches.length >= 1);
    assert.equal(searchData.matches[0].id, 'INC-1042');

    const getRes = await client.request('tools/call', {
      name: 'get_incident',
      arguments: { incidentId: 'inc-1042' },
    });
    assert.ok(!getRes.isError);
    const incData = JSON.parse(getRes.content[0].text);
    assert.equal(incData.id, 'INC-1042');
    assert.equal(incData._artifact, undefined);
    assert.ok(Array.isArray(incData.resolutionSteps) && incData.resolutionSteps.length >= 1);

    const missingRes = await client.request('tools/call', {
      name: 'get_incident',
      arguments: { incidentId: 'INC-9999' },
    });
    assert.equal(missingRes.isError, true);
  } finally {
    await client.close();
  }
});
