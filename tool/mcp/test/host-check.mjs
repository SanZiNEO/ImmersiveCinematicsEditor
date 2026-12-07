import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [entryArg, descriptorArg, host, workspace, scriptPath = 'mcp-acceptance.json'] = process.argv.slice(2);
assert(entryArg && descriptorArg && workspace && ['electron', 'aui'].includes(host),
  'Usage: node host-check.mjs <installed index.js> <instance.json> <electron|aui> <workspace> [mcp-acceptance.json]');
const pathParts = scriptPath.split('/');
assert.equal(pathParts.pop(), 'mcp-acceptance.json');
assert(pathParts.every((part) => /^[a-zA-Z0-9_-]+$/.test(part)));
const fixture = resolve(workspace, 'scripts', scriptPath);

async function readFov() {
  const script = JSON.parse(await readFile(fixture, 'utf8'));
  const clips = script.timeline.tracks.flatMap((track) => track.clips).filter((clip) => clip.id === '34');
  assert.equal(clips.length, 1, 'The fixture must contain one clip with ID 34');
  return clips[0].objects.fov.value;
}

assert.equal(await readFov(), 70, 'The isolated fixture must start at FOV 70');

const entry = resolve(entryArg);
const descriptor = JSON.parse(await readFile(descriptorArg, 'utf8'));
const url = descriptor.url ?? `http://127.0.0.1:${descriptor.port}`;
const requireFromMcp = createRequire(entry);
const importSdk = (specifier) => import(pathToFileURL(requireFromMcp.resolve(specifier)).href);
const { Client } = await importSdk('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = await importSdk('@modelcontextprotocol/sdk/client/stdio.js');
const client = new Client({ name: 'ic-host-acceptance', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entry],
  env: { IC_EDITOR_URL: url, IC_EDITOR_TOKEN: descriptor.token },
});

async function call(name, args = {}, expectFailure = false) {
  const reply = await client.callTool({ name, arguments: args });
  const item = reply.content.find((entry) => entry.type === 'text');
  const payload = JSON.parse(item.text);
  assert.equal(Boolean(reply.isError), expectFailure, `${name}: ${payload.code ?? ''} ${payload.message ?? ''}`);
  return payload;
}

// The methods this check invokes below, plus the newer catalog tools; do not pin the total.
const REQUIRED_METHODS = [
  'editor_context',
  'workspace_open',
  'script_list',
  'script_open',
  'clip_inspect',
  'object_schema',
  'object_edit',
  'script_save',
  'schema_query',
  'registry_query',
  'nearby_entities',
];

try {
  await client.connect(transport);
  const context = await call('editor_context');
  assert.equal(context.host, host);
  for (const method of REQUIRED_METHODS) {
    assert(context.methods.includes(method), `The host must expose the ${method} method`);
  }
  await call('workspace_open');
  await call('script_list');
  const opened = await call('script_open', { path: scriptPath });
  const target = { documentId: opened.documentId };
  const before = await call('clip_inspect', { ...target, clipId: '34' });
  const clipRef = before.clip?.clipRef ?? before.clipRef;
  const schema = await call('object_schema', { ...target, clipRef });
  const fieldPath = schema.fields
    .map((field) => field.fieldPath ?? field.path)
    .find((path) => Array.isArray(path) && path.length === 1 && path[0] === 'fov');
  assert(fieldPath, 'The host schema must expose the CAMERA fov field');
  const request = {
    ...target,
    clipRef,
    expectedRevision: opened.revision,
    schemaRevision: schema.schemaRevision,
    operations: [{ kind: 'setValue', fieldPath, value: 67 }],
  };
  const edit = await call('object_edit', request);
  assert(edit.revision > opened.revision);
  assert.equal(await readFov(), 70, 'An in-memory edit must not write the script');
  const conflict = await call('object_edit', request, true);
  assert.match(conflict.code, /revision/i);
  const saved = await call('script_save', { ...target, expectedRevision: edit.revision });
  assert(saved.saved === true || saved.path === scriptPath, 'Expected a successful save response');
  const savedFov = await readFov();
  assert.equal(savedFov, 67, 'The saved script must contain the requested FOV');
  console.log(JSON.stringify({ host, scriptPath, editRevision: edit.revision, savedFov, validation: saved.validation ?? null }));
} finally {
  await client.close();
}
