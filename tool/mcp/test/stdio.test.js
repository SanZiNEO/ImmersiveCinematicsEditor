import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ENTRY = fileURLToPath(new URL('../index.js', import.meta.url));
const TOKEN = 'stdio-instance-token';
const TOOL_NAMES = [
  'clip_inspect',
  'editor_context',
  'field_schema',
  'nearby_entities',
  'object_edit',
  'object_schema',
  'player_state',
  'pose_calculate',
  'registry_query',
  'registry_search',
  'schema_query',
  'script_edit',
  'script_list',
  'script_open',
  'script_read',
  'script_save',
  'workspace_open',
];

function sendJson(res, payload, status = 200) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function success(res, requestId, result) {
  sendJson(res, { version: 1, requestId, ok: true, result });
}

async function startHost(t, handler) {
  const requests = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body;
      try {
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        body = undefined;
      }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body, raw });
      handler(req, res, body);
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(() => resolve()));
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests, server };
}

async function startSession(t, host) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: { IC_EDITOR_URL: host.url, IC_EDITOR_TOKEN: TOKEN },
    stderr: 'pipe',
  });
  const stderr = [];
  transport.stderr?.on('data', (chunk) => stderr.push(chunk));

  const client = new Client({ name: 'ic-editor-mcp-stdio-test', version: '0.0.0' });
  t.after(async () => {
    await client.close().catch(() => {});
  });

  try {
    await client.connect(transport);
  } catch (error) {
    throw new Error(
      `MCP server failed to start: ${error.message}\n${Buffer.concat(stderr).toString('utf8')}`,
    );
  }
  return { client, transport };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('forwards batched edits and returns structured results', async (t) => {
  const receipt = { documentId: 'intro', revision: 4, applied: 1, results: [] };
  const host = await startHost(t, (_req, res, body) => success(res, body.requestId, receipt));
  const { client } = await startSession(t, host);
  const objects = [{ path: 'yaw', keyframes: { mode: 'replace', frames: [{ time: 0, value: 90 }] } }];
  const edit = await client.callTool({ name: 'object_edit', arguments: { documentId: 'intro', clipId: 'clip_1', objects } });
  assert.deepEqual(edit.structuredContent, receipt);
  assert.deepEqual(host.requests[0].body.params, { documentId: 'intro', clipId: 'clip_1', objects });

  const malformed = await client.callTool({ name: 'script_edit', arguments: {
    documentId: 'intro', operations: [{ op: 'clip.add', trackId: 'CAMERA#0', duration: 5 }],
  } });
  assert.equal(malformed.isError, true);
  assert.equal(host.requests.length, 1);

  const geometry = await client.callTool({ name: 'pose_calculate', arguments: {
    operations: [{ op: 'look_at', from: { x: 0, y: 0, z: 0 }, to: { x: 10, y: 10, z: 0 } }],
  } });
  assert.equal(geometry.structuredContent.results[0].yaw, -90);
  assert.equal(geometry.structuredContent.results[0].pitch, -45);
  assert.equal(host.requests.length, 1);
});

test(
  'exposes the tool table over stdio without implicit host requests and preserves host results',
  { timeout: 20_000 },
  async (t) => {
    const host = await startHost(t, (req, res, body) => {
      if (body.params.query === 'deny') {
        sendJson(
          res,
          {
            version: 1,
            requestId: body.requestId,
            ok: false,
            error: {
              code: 'workspace_unauthorized',
              message: 'No workspace is open.',
              details: { workspace: null },
            },
          },
          401,
        );
        return;
      }
      success(res, body.requestId, { scripts: ['hero.ice'] });
    });

    const { client } = await startSession(t, host);

    const listed = await client.listTools();
    assert.equal(listed.tools.length, TOOL_NAMES.length);
    assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), TOOL_NAMES);
    for (const tool of listed.tools) {
      assert.equal(tool.inputSchema.type, 'object');
    }
    // Neither initialize nor tools/list may touch the editor host.
    assert.equal(host.requests.length, 0);

    const rejected = await client.callTool({
      name: 'script_list',
      arguments: { query: 'hero', unexpected: true },
    });
    assert.equal(rejected.isError, true);
    assert.equal(JSON.parse(rejected.content[0].text).code, 'invalid_params');
    assert.equal(host.requests.length, 0);

    const accepted = await client.callTool({
      name: 'script_list',
      arguments: { query: 'hero' },
    });
    assert.equal(accepted.isError, undefined);
    assert.deepEqual(JSON.parse(accepted.content[0].text), { scripts: ['hero.ice'] });
    assert.equal(host.requests.length, 1);
    assert.equal(host.requests[0].method, 'POST');
    assert.equal(host.requests[0].url, '/v1/call');
    assert.equal(host.requests[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.match(host.requests[0].headers['content-type'], /^application\/json/);
    assert.deepEqual(host.requests[0].body, {
      version: 1,
      requestId: host.requests[0].body.requestId,
      method: 'script_list',
      params: { query: 'hero' },
    });
    assert.match(
      host.requests[0].body.requestId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );

    const failed = await client.callTool({
      name: 'script_list',
      arguments: { query: 'deny' },
    });
    assert.equal(failed.isError, true);
    assert.deepEqual(JSON.parse(failed.content[0].text), {
      code: 'workspace_unauthorized',
      message: 'No workspace is open.',
      details: { workspace: null },
    });
    assert.equal(host.requests.length, 2);
  },
);

test(
  'forwards concurrent edit, edit, and save over one MCP connection in submission order',
  { timeout: 20_000 },
  async (t) => {
    let releaseSubmissions;
    const allSubmitted = new Promise((resolve) => {
      releaseSubmissions = resolve;
    });
    let heldFirstEdit = false;
    const seen = [];

    const host = await startHost(t, (req, res, body) => {
      if (body.method === 'object_edit') {
        seen.push({ method: body.method, value: body.params.operations[0].value });
        if (!heldFirstEdit) {
          heldFirstEdit = true;
          // Hold the first edit until every tools/call message has been written, then
          // give the child a moment to dispatch the queued messages before answering.
          allSubmitted.then(async () => {
            await delay(100);
            success(res, body.requestId, { applied: body.params.operations[0].value });
          });
          return;
        }
        success(res, body.requestId, { applied: body.params.operations[0].value });
        return;
      }
      seen.push({ method: body.method, params: body.params });
      success(res, body.requestId, { saved: true });
    });

    const { client, transport } = await startSession(t, host);

    const send = transport.send.bind(transport);
    let submittedCalls = 0;
    transport.send = async (message, options) => {
      await send(message, options);
      if (message.method === 'tools/call') {
        submittedCalls += 1;
        if (submittedCalls === 3) {
          releaseSubmissions();
        }
      }
    };

    const editArguments = (value) => ({
      documentId: 'document-1',
      clipRef: 'clip-ref-1',
      expectedRevision: 2,
      schemaRevision: 'schema-1',
      operations: [{ kind: 'setValue', fieldPath: ['position', 'x'], value }],
    });
    const saveArguments = { documentId: 'document-1', expectedRevision: 2 };

    const results = await Promise.all([
      client.callTool({ name: 'object_edit', arguments: editArguments(1) }),
      client.callTool({ name: 'object_edit', arguments: editArguments(2) }),
      client.callTool({ name: 'script_save', arguments: saveArguments }),
    ]);

    assert.equal(submittedCalls, 3);
    assert.deepEqual(seen, [
      { method: 'object_edit', value: 1 },
      { method: 'object_edit', value: 2 },
      { method: 'script_save', params: saveArguments },
    ]);
    assert.deepEqual(JSON.parse(results[0].content[0].text), { applied: 1 });
    assert.deepEqual(JSON.parse(results[1].content[0].text), { applied: 2 });
    assert.deepEqual(JSON.parse(results[2].content[0].text), { saved: true });
  },
);

test(
  'validates and forwards read-only registry and nearby entity queries',
  { timeout: 20_000 },
  async (t) => {
    const host = await startHost(t, (req, res, body) => {
      if (body.method === 'registry_query') {
        success(res, body.requestId, {
          kind: body.params.kind,
          matches: ['minecraft:diamond'],
        });
        return;
      }
      if (body.method === 'nearby_entities') {
        if (body.params.query === 'deny') {
          sendJson(res, {
            version: 1,
            requestId: body.requestId,
            ok: false,
            error: { code: 'world_unavailable', message: 'No world loaded.' },
          });
          return;
        }
        success(res, body.requestId, {
          dimension: 'minecraft:overworld',
          origin: { x: 0, y: 64, z: 0 },
          matches: [],
          truncated: false,
        });
        return;
      }
      success(res, body.requestId, {});
    });

    const { client } = await startSession(t, host);

    const listed = await client.listTools();
    const registry = listed.tools.find((tool) => tool.name === 'registry_query');
    const nearby = listed.tools.find((tool) => tool.name === 'nearby_entities');
    assert.ok(registry);
    assert.deepEqual(registry.inputSchema.required, ['kind']);
    assert.deepEqual(registry.inputSchema.properties.kind.enum, [
      'item',
      'block',
      'entity_type',
      'sound',
      'biome',
      'dimension',
      'structure',
      'advancement',
    ]);
    assert.equal(registry.inputSchema.properties.limit.default, 20);
    assert.ok(nearby);
    assert.equal(nearby.inputSchema.properties.radius.default, 32);
    assert.equal(nearby.inputSchema.properties.limit.default, 20);
    assert.equal(host.requests.length, 0);

    const invalidCalls = [
      ['registry_query', { kind: 'loot' }],
      ['registry_query', { kind: 'item', limit: 101 }],
      ['registry_query', { kind: 'item', unexpected: true }],
      ['nearby_entities', { radius: 0 }],
      ['nearby_entities', { radius: 129 }],
      ['nearby_entities', { typeId: 'zombie' }],
      ['nearby_entities', { limit: 0 }],
    ];
    for (const [name, args] of invalidCalls) {
      const rejected = await client.callTool({ name, arguments: args });
      assert.equal(rejected.isError, true);
      assert.equal(JSON.parse(rejected.content[0].text).code, 'invalid_params');
    }
    assert.equal(host.requests.length, 0);

    const registryCall = await client.callTool({
      name: 'registry_query',
      arguments: { kind: 'item', query: 'diamond' },
    });
    assert.equal(registryCall.isError, undefined);
    assert.deepEqual(JSON.parse(registryCall.content[0].text), {
      kind: 'item',
      matches: ['minecraft:diamond'],
    });
    assert.deepEqual(host.requests.at(-1).body.params, {
      kind: 'item',
      query: 'diamond',
      limit: 20,
    });

    const nearbyCall = await client.callTool({
      name: 'nearby_entities',
      arguments: {},
    });
    assert.equal(nearbyCall.isError, undefined);
    assert.deepEqual(JSON.parse(nearbyCall.content[0].text), {
      dimension: 'minecraft:overworld',
      origin: { x: 0, y: 64, z: 0 },
      matches: [],
      truncated: false,
    });
    assert.deepEqual(host.requests.at(-1).body.params, { radius: 32, limit: 20 });

    const worldError = await client.callTool({
      name: 'nearby_entities',
      arguments: { radius: 8, query: 'deny' },
    });
    assert.equal(worldError.isError, true);
    assert.deepEqual(JSON.parse(worldError.content[0].text), {
      code: 'world_unavailable',
      message: 'No world loaded.',
    });
  },
);
