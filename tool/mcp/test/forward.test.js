import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { createEditorClient } from '../forward.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = 'instance-token';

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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('posts the versioned envelope to /v1/call with a bearer token', async (t) => {
  const host = await startHost(t, (req, res, body) => {
    success(res, body.requestId, { echoed: body.method });
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  const result = await client.call('script_list', { query: 'hero' });

  assert.deepEqual(result, { echoed: 'script_list' });
  assert.equal(host.requests.length, 1);
  const [request] = host.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/v1/call');
  assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
  assert.match(request.headers['content-type'], /^application\/json/);
  assert.deepEqual(request.body, {
    version: 1,
    requestId: request.body.requestId,
    method: 'script_list',
    params: { query: 'hero' },
  });
  assert.match(request.body.requestId, UUID);
});

test('generates a distinct request id for each automatically identified call', async (t) => {
  const host = await startHost(t, (req, res, body) => {
    success(res, body.requestId, { id: body.requestId });
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  const first = await client.call('script_list', {});
  const second = await client.call('script_list', {});

  assert.match(first.id, UUID);
  assert.match(second.id, UUID);
  assert.notEqual(first.id, second.id);
  assert.equal(host.requests.length, 2);
});

test('uses an explicit request id verbatim on every call', async (t) => {
  const host = await startHost(t, (req, res, body) => {
    success(res, body.requestId, { id: body.requestId });
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  const first = await client.call('script_open', { path: 'a.ice' }, { requestId: 'fixed-id-1' });
  const second = await client.call('script_open', { path: 'a.ice' }, { requestId: 'fixed-id-1' });

  assert.equal(first.id, 'fixed-id-1');
  assert.equal(second.id, 'fixed-id-1');
  assert.deepEqual(
    host.requests.map((request) => request.body.requestId),
    ['fixed-id-1', 'fixed-id-1'],
  );
});

test('serializes all calls and preserves order', async (t) => {
  let active = 0;
  let maxActive = 0;
  const order = [];
  const host = await startHost(t, async (req, res, body) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push(body.params.n);
    if (body.params.n === 1) {
      await delay(50);
    }
    active -= 1;
    success(res, body.requestId, { n: body.params.n });
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  const results = await Promise.all([
    client.call('script_save', { n: 1 }),
    client.call('script_list', { n: 2 }),
    client.call('object_edit', { n: 3 }),
  ]);

  assert.equal(maxActive, 1);
  assert.deepEqual(order, [1, 2, 3]);
  assert.deepEqual(
    results.map((result) => result.n),
    [1, 2, 3],
  );
});

test('surfaces a host error verbatim and releases the queue', async (t) => {
  const host = await startHost(t, (req, res, body) => {
    if (body.params.fail) {
      sendJson(res, {
        version: 1,
        requestId: body.requestId,
        ok: false,
        error: {
          code: 'revision_conflict',
          message: 'The document revision changed.',
          details: { expectedRevision: 3, actualRevision: 4 },
        },
      });
      return;
    }
    success(res, body.requestId, { saved: true });
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  await assert.rejects(client.call('script_save', { fail: true }), (error) => {
    assert.equal(error.code, 'revision_conflict');
    assert.equal(error.message, 'The document revision changed.');
    assert.deepEqual(error.details, { expectedRevision: 3, actualRevision: 4 });
    return true;
  });
  assert.equal(host.requests.length, 1);

  const result = await client.call('script_save', { fail: false });
  assert.deepEqual(result, { saved: true });
  assert.equal(host.requests.length, 2);
});

test('rejects malformed response envelopes without retrying', async (t) => {
  const responses = {
    version: (id) => ({ version: 2, requestId: id, ok: true, result: {} }),
    request_id: (id) => ({ version: 1, requestId: 'someone-else', ok: true, result: {} }),
    ok_missing: (id) => ({ version: 1, requestId: id, result: {} }),
    ok_type: (id) => ({ version: 1, requestId: id, ok: 'true', result: {} }),
    result_missing: (id) => ({ version: 1, requestId: id, ok: true }),
    error_shape: (id) => ({ version: 1, requestId: id, ok: false, error: 'boom' }),
    error_code: (id) => ({ version: 1, requestId: id, ok: false, error: { message: 'missing code' } }),
    error_message: (id) => ({ version: 1, requestId: id, ok: false, error: { code: 'NO_MESSAGE' } }),
    success_with_error: (id) => ({
      version: 1,
      requestId: id,
      ok: true,
      result: {},
      error: { code: 'UNEXPECTED', message: 'a success envelope cannot carry an error' },
    }),
    success_with_null_error: (id) => ({ version: 1, requestId: id, ok: true, result: {}, error: null }),
    error_with_result: (id) => ({
      version: 1,
      requestId: id,
      ok: false,
      result: {},
      error: { code: 'REJECTED', message: 'a failure envelope cannot carry a result' },
    }),
    error_with_null_result: (id) => ({
      version: 1,
      requestId: id,
      ok: false,
      result: null,
      error: { code: 'REJECTED', message: 'a failure envelope cannot carry a result' },
    }),
  };
  const host = await startHost(t, (req, res, body) => {
    const variant = body.params.variant;
    if (variant === 'bad_json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('not json');
      return;
    }
    if (variant === 'empty') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('');
      return;
    }
    sendJson(res, responses[variant](body.requestId));
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  const variants = [...Object.keys(responses), 'bad_json', 'empty'];
  for (const variant of variants) {
    await assert.rejects(client.call('script_list', { variant }), (error) => {
      assert.equal(error.code, 'protocol_error');
      assert.equal(error.message, 'The editor host returned an invalid response.');
      return true;
    });
  }
  assert.equal(host.requests.length, variants.length);
});

test('reports HTTP failures and only surfaces matching error envelopes', async (t) => {
  const host = await startHost(t, (req, res, body) => {
    if (body.params.variant === 'plain500') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('internal failure');
      return;
    }
    if (body.params.variant === 'envelope401') {
      sendJson(
        res,
        {
          version: 1,
          requestId: body.requestId,
          ok: false,
          error: { code: 'unauthorized', message: 'Session token rejected.' },
        },
        401,
      );
      return;
    }
    if (body.params.variant === 'ambiguous500' || body.params.variant === 'success_with_error500') {
      const envelope = {
        version: 1,
        requestId: body.requestId,
        result: { ok: true },
        error: { code: 'unauthorized', message: 'Session token rejected.' },
      };
      sendJson(res, { ...envelope, ok: body.params.variant === 'success_with_error500' }, 500);
      return;
    }
    success(res, body.requestId, { ok: true });
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  await assert.rejects(client.call('script_list', { variant: 'plain500' }), (error) => {
    assert.equal(error.code, 'http_error');
    assert.equal(error.details.status, 500);
    return true;
  });
  await assert.rejects(client.call('script_list', { variant: 'envelope401' }), (error) => {
    assert.equal(error.code, 'unauthorized');
    assert.equal(error.message, 'Session token rejected.');
    return true;
  });
  for (const variant of ['ambiguous500', 'success_with_error500']) {
    await assert.rejects(client.call('script_list', { variant }), (error) => {
      assert.equal(error.code, 'http_error');
      assert.equal(error.details.status, 500);
      return true;
    });
  }
  assert.deepEqual(await client.call('script_list', {}), { ok: true });
  assert.equal(host.requests.length, 5);
});

test('does not follow redirects', async (t) => {
  const redirected = await startHost(t, (req, res, body) => {
    success(res, body.requestId, { followed: true });
  });
  const host = await startHost(t, (req, res) => {
    res.writeHead(302, { location: `${redirected.url}/v1/call` });
    res.end();
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  await assert.rejects(client.call('script_list', {}), (error) => {
    assert.equal(error.code, 'http_error');
    assert.equal(error.details.status, 302);
    return true;
  });
  assert.equal(redirected.requests.length, 0);
});

test('reports a dropped connection as an unknown result and releases the queue', async (t) => {
  const host = await startHost(t, (req, res, body) => {
    if (body.params.drop) {
      req.socket.destroy();
      return;
    }
    success(res, body.requestId, { recovered: true });
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  await assert.rejects(client.call('workspace_open', { drop: true }), (error) => {
    assert.equal(error.code, 'connection_failed');
    assert.match(error.message, /unknown/);
    return true;
  });
  assert.deepEqual(await client.call('workspace_open', {}), { recovered: true });
});

test('times out with an unknown result and releases the queue', async (t) => {
  const host = await startHost(t, (req, res, body) => {
    if (body.params.hang) {
      return;
    }
    success(res, body.requestId, { answered: true });
  });
  const client = createEditorClient({ url: host.url, token: TOKEN, timeoutMs: 500 });

  await assert.rejects(client.call('object_edit', { hang: true }), (error) => {
    assert.equal(error.code, 'timeout');
    assert.match(error.message, /unknown/);
    return true;
  });
  assert.equal(host.requests.length, 1);
  assert.deepEqual(await client.call('object_edit', {}), { answered: true });
});

test('validates the editor_context host, fields, and method table', async (t) => {
  const valid = {
    electron: {
      host: 'electron',
      methods: ['editor_context', 'script_list', 'object_edit'],
      workspace: { id: 'workspace-1' },
      document: null,
      ready: true,
    },
    aui: {
      host: 'aui',
      methods: [
        'editor_context',
        'script_open',
        'script_save',
        'registry_query',
        'nearby_entities',
      ],
      workspace: null,
      document: { id: 'document-1', revision: 2 },
    },
  };
  const invalid = {
    result_null: null,
    host_bad: { host: 'web', methods: [], workspace: null, document: null },
    methods_missing: { host: 'electron', workspace: null, document: null },
    methods_bad: { host: 'electron', methods: 'editor_context', workspace: null, document: null },
    methods_unknown: {
      host: 'electron',
      methods: ['editor_context', 'run_shell'],
      workspace: null,
      document: null,
    },
    methods_duplicate: {
      host: 'electron',
      methods: ['editor_context', 'editor_context'],
      workspace: null,
      document: null,
    },
    workspace_missing: { host: 'electron', methods: [], document: null },
    workspace_bad: { host: 'electron', methods: [], workspace: 'workspace-1', document: null },
    document_missing: { host: 'aui', methods: [], workspace: null },
    document_bad: { host: 'aui', methods: [], workspace: null, document: [] },
  };
  const reasons = {
    result_null: 'editor_context_result',
    host_bad: 'editor_context_host',
    methods_missing: 'editor_context_methods',
    methods_bad: 'editor_context_methods',
    methods_unknown: 'editor_context_method',
    methods_duplicate: 'editor_context_method_duplicate',
    workspace_missing: 'editor_context_workspace',
    workspace_bad: 'editor_context_workspace',
    document_missing: 'editor_context_document',
    document_bad: 'editor_context_document',
  };
  const host = await startHost(t, (req, res, body) => {
    const variant = body.params.variant;
    success(res, body.requestId, variant in valid ? valid[variant] : invalid[variant]);
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  for (const variant of Object.keys(valid)) {
    assert.deepEqual(await client.call('editor_context', { variant }), valid[variant]);
  }
  for (const variant of Object.keys(invalid)) {
    await assert.rejects(client.call('editor_context', { variant }), (error) => {
      assert.equal(error.code, 'protocol_error');
      assert.equal(error.details.reason, reasons[variant]);
      return true;
    });
  }
});

test('rejects requests that are not part of the tool table before sending', async (t) => {
  const host = await startHost(t, (req, res, body) => {
    success(res, body.requestId, {});
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  await assert.rejects(client.call('run_shell', {}), (error) => error.code === 'invalid_request');
  await assert.rejects(client.call('script_list', []), (error) => error.code === 'invalid_request');
  await assert.rejects(client.call('script_list', {}, { requestId: 42 }), (error) => {
    assert.equal(error.code, 'invalid_request');
    return true;
  });
  await assert.rejects(client.call('script_list', {}, null), (error) => {
    assert.equal(error.code, 'invalid_request');
    return true;
  });
  assert.equal(host.requests.length, 0);

  await client.call('script_list');
  assert.deepEqual(host.requests[0].body.params, {});
});

test('accepts the read-only registry and nearby query methods', async (t) => {
  const host = await startHost(t, (req, res, body) => {
    success(res, body.requestId, { echoed: body.method, params: body.params });
  });
  const client = createEditorClient({ url: host.url, token: TOKEN });

  const registry = await client.call('registry_query', {
    kind: 'item',
    query: 'diamond',
    limit: 5,
  });
  assert.deepEqual(registry, {
    echoed: 'registry_query',
    params: { kind: 'item', query: 'diamond', limit: 5 },
  });

  const nearby = await client.call('nearby_entities', { radius: 8, limit: 2 });
  assert.deepEqual(nearby, {
    echoed: 'nearby_entities',
    params: { radius: 8, limit: 2 },
  });
  assert.deepEqual(
    host.requests.map((request) => request.body.method),
    ['registry_query', 'nearby_entities'],
  );
});

test('rejects requests above the configured size limit before sending', async (t) => {
  const host = await startHost(t, (req, res, body) => {
    success(res, body.requestId, {});
  });
  const client = createEditorClient({ url: host.url, token: TOKEN, maxRequestBytes: 256 });

  await assert.rejects(client.call('script_list', { blob: 'x'.repeat(512) }), (error) => {
    assert.equal(error.code, 'request_too_large');
    assert.equal(error.details.limit, 256);
    return true;
  });
  assert.equal(host.requests.length, 0);
});

test('rejects responses above the configured size limit', async (t) => {
  const host = await startHost(t, (req, res, body) => {
    success(res, body.requestId, { note: 'x'.repeat(512) });
  });
  const client = createEditorClient({ url: host.url, token: TOKEN, maxResponseBytes: 128 });

  await assert.rejects(client.call('script_list', {}), (error) => {
    assert.equal(error.code, 'response_too_large');
    assert.match(error.message, /unknown/);
    return true;
  });
  assert.equal(host.requests.length, 1);
});

test('refuses editor targets that are not fixed loopback origins', () => {
  const invalidUrls = [
    'http://10.0.0.7:8317',
    'http://127.1:8317',
    'http://127.0.0.2:8317',
    'http://[::1]:8317',
    'http://[::ffff:127.0.0.1]:8317',
    'http://localhost:8317',
    'http://example.com:8317',
    'http://user:pw@127.0.0.1:8317',
    'http://127.0.0.1:8317/v1/call',
    'http://127.0.0.1:8317/foo/..',
    'http://127.0.0.1:8317/foo/.',
    'http://127.0.0.1:8317/?x=1',
    'http://127.0.0.1:8317/#x',
    'http://127.0.0.1:8317/?',
    'http://127.0.0.1:8317/#',
    'http://127.0.0.1:8317//',
    'http://127.0.0.1.:8317',
    'http://127.0.0.1:8317:99',
    'http://127.0.0.1:99999',
    ' http://127.0.0.1:8317',
    'http://127.0.0.1:8317 ',
    'http://0.0.0.0:8317',
    'ftp://127.0.0.1:8317',
    'not-a-url',
    '',
  ];
  for (const url of invalidUrls) {
    assert.throws(() => createEditorClient({ url, token: TOKEN }), (error) => {
      assert.equal(error.code, 'invalid_url');
      return true;
    }, url);
  }

  for (const url of [
    'http://127.0.0.1',
    'http://127.0.0.1:8317',
    'http://127.0.0.1:8317/',
    'https://127.0.0.1:8317/',
  ]) {
    assert.equal(
      typeof createEditorClient({ url, token: TOKEN }).call,
      'function',
      url,
    );
  }
});

test('requires an opaque token without whitespace or control characters', () => {
  const url = 'http://127.0.0.1:8317';
  for (const token of [undefined, '', 42, 'bad token', 'bad\ntoken']) {
    assert.throws(() => createEditorClient({ url, token }), (error) => {
      assert.equal(error.code, 'invalid_token');
      return true;
    });
  }
});
