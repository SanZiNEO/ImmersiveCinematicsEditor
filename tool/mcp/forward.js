import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

const PROTOCOL_VERSION = 1;
const CALL_PATH = '/v1/call';
const TOOL_METHODS = Object.freeze([
  'editor_context',
  'workspace_open',
  'script_list',
  'script_open',
  'clip_inspect',
  'object_schema',
  'schema_query',
  'object_edit',
  'script_save',
  'registry_query',
  'nearby_entities',
  'script_read',
  'script_edit',
  'field_schema',
  'registry_search',
  'player_state',
]);
const HOST_KINDS = Object.freeze(['electron', 'aui']);

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REQUEST_BYTES = 1_048_576;
const DEFAULT_MAX_RESPONSE_BYTES = 4_194_304;
const MAX_TOKEN_BYTES = 8_192;
const MAX_REQUEST_ID_LENGTH = 256;

function clientError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) {
    error.details = details;
  }
  return error;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function invalidUrl(message) {
  return clientError('invalid_url', message);
}

const LOOPBACK_ORIGIN = /^https?:\/\/127\.0\.0\.1(?::\d+)?\/?$/i;

function resolveTarget(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw invalidUrl('IC_EDITOR_URL must be a non-empty string.');
  }
  // Check the raw text before the URL parser normalizes paths, queries, fragments, or hosts.
  if (rawUrl !== rawUrl.trim() || !LOOPBACK_ORIGIN.test(rawUrl)) {
    throw invalidUrl(
      'IC_EDITOR_URL must be http://127.0.0.1 or https://127.0.0.1 with an optional numeric port and an optional single trailing slash; paths, queries, fragments, credentials, and other hosts are not supported.',
    );
  }
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw invalidUrl('IC_EDITOR_URL is not a valid absolute URL.');
  }
  return { url, hostname: '127.0.0.1' };
}

function validateToken(token) {
  if (typeof token !== 'string' || token.length === 0) {
    throw clientError('invalid_token', 'IC_EDITOR_TOKEN must be a non-empty string.');
  }
  if (Buffer.byteLength(token, 'utf8') > MAX_TOKEN_BYTES) {
    throw clientError('invalid_token', 'IC_EDITOR_TOKEN is too long.');
  }
  if (/[\u0000-\u001f\u007f]/.test(token) || /\s/.test(token)) {
    throw clientError('invalid_token', 'IC_EDITOR_TOKEN must not contain whitespace or control characters.');
  }
  return token;
}

function positiveNumber(value, name, fallback) {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw clientError('invalid_options', `${name} must be a positive finite number.`);
  }
  return value;
}

function positiveInteger(value, name, fallback) {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw clientError('invalid_options', `${name} must be a positive safe integer.`);
  }
  return value;
}

function prepareCall(method, params, options, limits) {
  if (typeof method !== 'string' || !TOOL_METHODS.includes(method)) {
    throw clientError('invalid_request', `Unknown editor method: ${String(method)}.`);
  }
  if (!isPlainObject(options)) {
    throw clientError('invalid_request', 'call options must be an object.');
  }
  const actualParams = params === undefined ? {} : params;
  if (!isPlainObject(actualParams)) {
    throw clientError('invalid_request', 'call params must be a JSON object.');
  }
  const requestId = options.requestId === undefined ? randomUUID() : options.requestId;
  if (typeof requestId !== 'string' || requestId.length === 0) {
    throw clientError('invalid_request', 'requestId must be a non-empty string.');
  }
  if (requestId.length > MAX_REQUEST_ID_LENGTH) {
    throw clientError('invalid_request', `requestId must be at most ${MAX_REQUEST_ID_LENGTH} characters.`);
  }

  let body;
  try {
    body = JSON.stringify({
      version: PROTOCOL_VERSION,
      requestId,
      method,
      params: actualParams,
    });
  } catch {
    throw clientError('invalid_request', 'call params must be JSON-serializable.');
  }
  const size = Buffer.byteLength(body, 'utf8');
  if (size > limits.maxRequestBytes) {
    throw clientError(
      'request_too_large',
      `Request body is ${size} bytes; the limit is ${limits.maxRequestBytes} bytes.`,
      { size, limit: limits.maxRequestBytes },
    );
  }
  return { body, requestId, method };
}

function protocolError(reason, details) {
  return clientError('protocol_error', 'The editor host returned an invalid response.', {
    reason,
    ...details,
  });
}

function validateEditorContext(result) {
  if (!isPlainObject(result)) {
    throw protocolError('editor_context_result', { method: 'editor_context' });
  }
  if (!HOST_KINDS.includes(result.host)) {
    throw protocolError('editor_context_host', { host: result.host });
  }
  if (!Array.isArray(result.methods)) {
    throw protocolError('editor_context_methods', { method: 'editor_context' });
  }
  const seen = new Set();
  for (const entry of result.methods) {
    if (typeof entry !== 'string' || !TOOL_METHODS.includes(entry)) {
      throw protocolError('editor_context_method', { method: entry });
    }
    if (seen.has(entry)) {
      throw protocolError('editor_context_method_duplicate', { method: entry });
    }
    seen.add(entry);
  }
  if (!hasOwn(result, 'workspace') || !(result.workspace === null || isPlainObject(result.workspace))) {
    throw protocolError('editor_context_workspace', { method: 'editor_context' });
  }
  if (!hasOwn(result, 'document') || !(result.document === null || isPlainObject(result.document))) {
    throw protocolError('editor_context_document', { method: 'editor_context' });
  }
}

function hostError(error) {
  const result = new Error(error.message);
  result.code = error.code;
  if (hasOwn(error, 'details')) {
    result.details = error.details;
  }
  return result;
}

function validHostError(error) {
  return (
    isPlainObject(error) &&
    typeof error.code === 'string' &&
    error.code.length > 0 &&
    typeof error.message === 'string' &&
    error.message.length > 0
  );
}

function classifyEnvelope(envelope, requestId) {
  if (!isPlainObject(envelope)) {
    return { kind: 'invalid', reason: 'envelope' };
  }
  if (envelope.version !== PROTOCOL_VERSION) {
    return {
      kind: 'invalid',
      reason: 'version',
      details: { expected: PROTOCOL_VERSION, actual: envelope.version },
    };
  }
  if (envelope.requestId !== requestId) {
    return { kind: 'invalid', reason: 'request_id' };
  }
  if (typeof envelope.ok !== 'boolean') {
    return { kind: 'invalid', reason: 'ok' };
  }
  if (envelope.ok) {
    if (hasOwn(envelope, 'error')) {
      return { kind: 'invalid', reason: 'ambiguous' };
    }
    if (!hasOwn(envelope, 'result')) {
      return { kind: 'invalid', reason: 'result' };
    }
    return { kind: 'success', result: envelope.result };
  }
  if (hasOwn(envelope, 'result')) {
    return { kind: 'invalid', reason: 'ambiguous' };
  }
  if (!validHostError(envelope.error)) {
    return { kind: 'invalid', reason: 'error' };
  }
  return { kind: 'host_error', error: envelope.error };
}

function acceptEnvelope(envelope, requestId, method) {
  const classified = classifyEnvelope(envelope, requestId);
  if (classified.kind === 'invalid') {
    throw protocolError(classified.reason, classified.details);
  }
  if (classified.kind === 'host_error') {
    throw hostError(classified.error);
  }
  if (method === 'editor_context') {
    validateEditorContext(classified.result);
  }
  return classified.result;
}

function exchange(target, token, prepared, limits) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let request;
    let timer;

    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (request) {
        request.destroy();
      }
      reject(error);
    };

    timer = setTimeout(() => {
      fail(
        clientError(
          'timeout',
          'The editor host did not answer in time; the request may have been applied and the result is unknown.',
        ),
      );
    }, limits.timeoutMs);

    const transport = target.url.protocol === 'https:' ? https : http;
    try {
      request = transport.request(
        {
          protocol: target.url.protocol,
          hostname: target.hostname,
          port: target.url.port === '' ? undefined : Number(target.url.port),
          method: 'POST',
          path: CALL_PATH,
          agent: false,
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json',
            'content-length': Buffer.byteLength(prepared.body, 'utf8'),
            connection: 'close',
          },
        },
        (response) => {
          const chunks = [];
          let received = 0;

          response.on('data', (chunk) => {
            if (settled) {
              return;
            }
            received += chunk.length;
            if (received > limits.maxResponseBytes) {
              fail(
                clientError(
                  'response_too_large',
                  `Response body exceeded ${limits.maxResponseBytes} bytes; the result is unknown.`,
                  { limit: limits.maxResponseBytes },
                ),
              );
              response.destroy();
              return;
            }
            chunks.push(chunk);
          });

          response.on('aborted', () => {
            fail(
              clientError(
                'connection_failed',
                'The editor host closed the connection before the response completed; the result is unknown.',
              ),
            );
          });

          response.on('error', (cause) => {
            fail(
              clientError(
                'connection_failed',
                'The editor host connection failed while reading the response; the result is unknown.',
                { cause: String(cause?.message ?? cause) },
              ),
            );
          });

          response.on('end', () => {
            if (settled) {
              return;
            }
            settled = true;
            clearTimeout(timer);

            const status = response.statusCode ?? 0;
            const text = Buffer.concat(chunks).toString('utf8');

            if (status < 200 || status > 299) {
              const envelope = parseJson(text);
              const classified = classifyEnvelope(envelope, prepared.requestId);
              if (classified.kind === 'host_error') {
                reject(hostError(classified.error));
                return;
              }
              reject(
                clientError('http_error', `The editor host answered with HTTP ${status}.`, {
                  status,
                }),
              );
              return;
            }

            const envelope = parseJson(text);
            if (envelope === undefined) {
              reject(protocolError('json'));
              return;
            }
            try {
              resolve(acceptEnvelope(envelope, prepared.requestId, prepared.method));
            } catch (error) {
              reject(error);
            }
          });
        },
      );
    } catch (cause) {
      fail(
        clientError('connection_failed', 'Could not contact the editor host.', {
          cause: String(cause?.message ?? cause),
        }),
      );
      return;
    }

    request.on('error', (cause) => {
      fail(
        clientError(
          'connection_failed',
          'The connection to the editor host failed; the request may have been applied and the result is unknown.',
          { cause: String(cause?.message ?? cause) },
        ),
      );
    });

    try {
      request.end(prepared.body);
    } catch (cause) {
      fail(
        clientError('connection_failed', 'Could not send the request to the editor host.', {
          cause: String(cause?.message ?? cause),
        }),
      );
    }
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function createEditorClient({ url, token, timeoutMs, maxRequestBytes, maxResponseBytes } = {}) {
  const target = resolveTarget(url);
  const bearer = validateToken(token);
  const limits = {
    timeoutMs: positiveNumber(timeoutMs, 'timeoutMs', DEFAULT_TIMEOUT_MS),
    maxRequestBytes: positiveInteger(maxRequestBytes, 'maxRequestBytes', DEFAULT_MAX_REQUEST_BYTES),
    maxResponseBytes: positiveInteger(maxResponseBytes, 'maxResponseBytes', DEFAULT_MAX_RESPONSE_BYTES),
  };

  let tail = Promise.resolve();

  return {
    call(method, params, options = {}) {
      let prepared;
      try {
        prepared = prepareCall(method, params, options, limits);
      } catch (error) {
        return Promise.reject(error);
      }
      const result = tail.then(() => exchange(target, bearer, prepared, limits));
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}
