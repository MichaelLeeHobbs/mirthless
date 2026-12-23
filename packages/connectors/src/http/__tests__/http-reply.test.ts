// The status and headers of the answer to a request, set by the channel (D-583, #342).

import * as http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_MAX_BODY_BYTES } from '@galvanigraph/core-models';
import { stderr, type Result } from '@galvanigraph/core-util';
import type { DispatchResult, RawMessage } from '../../base.js';
import { freePort } from '../../__fixtures__/free-port.js';
import { makeMockLogger, type MockLogger } from '../../__fixtures__/mock-logger.js';
import { HttpReceiver, type HttpReceiverConfig } from '../http-receiver.js';

const PORT = await freePort();

let receiver: HttpReceiver | undefined;

afterEach(async () => {
  await receiver?.onStop();
  receiver = undefined;
});

interface Answered {
  readonly status: number | undefined;
  readonly headers: NodeJS.Dict<string[]>;
  readonly body: string;
  readonly wanted: readonly string[] | undefined;
  readonly errors: MockLogger['errors'];
}

/** What a sender of one request gets, with what the pipeline made of its message. */
async function answered(config: Partial<HttpReceiverConfig>, made: Partial<DispatchResult> | Error, path = '/'): Promise<Answered> {
  const { logger, errors } = makeMockLogger();
  receiver = new HttpReceiver({
    host: '127.0.0.1', port: PORT, path: '/', matchSubpaths: true, method: 'POST', responseContentType: 'text/plain', responseStatusCode: 200, errorStatusCode: 500,
    maxBodyBytes: DEFAULT_MAX_BODY_BYTES, bodyCharset: 'utf-8', ...config,
  }, logger);
  const raws: RawMessage[] = [];
  receiver.setDispatcher(async (raw) => {
    raws.push(raw);
    if (made instanceof Error) return { ok: false, value: null, error: stderr(made) } as Result<DispatchResult>;
    return { ok: true, value: { messageId: 9, response: 'body', ...made }, error: null } as Result<DispatchResult>;
  });
  expect((await receiver.onDeploy()).ok).toBe(true);
  expect((await receiver.onStart()).ok).toBe(true);
  const { res, body } = await new Promise<{ res: http.IncomingMessage; body: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path, method: 'POST', headers: { connection: 'close' } }, (answer) => {
      let text = '';
      answer.setEncoding('latin1').on('data', (chunk: string) => { text += chunk; }).on('end', () => { resolve({ res: answer, body: text }); });
    });
    req.on('error', reject).end('message');
  });
  return { status: res.statusCode, headers: res.headersDistinct, body, wanted: raws[0]?.variablesWanted, errors };
}

const FILLED = { responseStatusCode: '${status}', responseHeaders: { Location: '/orders/${orderId}', 'Cache-Control': 'no-store' }, responseHeadersVariable: 'more' };

describe('CONN-HTTP-09: the answer to a request', () => {
  it('has the status and headers that the scripts of the message set', async () => {
    const answer = await answered(FILLED, { variables: { status: 201, orderId: 7, more: { 'X-Warning': ['late', 'partial'], ETag: '"1"' } } });

    expect(answer).toMatchObject({
      status: 201, body: 'body', wanted: ['status', 'orderId', 'more'],
      headers: { location: ['/orders/7'], 'cache-control': ['no-store'], 'x-warning': ['late', 'partial'], etag: ['"1"'], 'content-type': ['text/plain'] },
    });
    expect(answer.errors).toEqual([]);
  });

  it('takes a value from the request when no script set one', async () => {
    const { headers } = await answered({ responseHeaders: { 'Content-Location': '${path}' } }, {}, '/orders/7');
    expect(headers['content-location']).toEqual(['/orders/7']);
  });

  it('is 200, without the headers that have no value, when no script set them', async () => {
    const { status, headers } = await answered(FILLED, { variables: { status: null } });
    expect(status).toBe(200);
    expect(headers).not.toHaveProperty('location');
    expect(headers['cache-control']).toEqual(['no-store']);
  });

  it('asks for no variables when nothing names one', async () => {
    const { wanted, status, headers } = await answered({ responseHeaders: { 'Content-Type': 'application/json' }, responseStatusCode: 202, responseHeadersVariable: '' }, {});
    expect({ wanted, status, type: headers['content-type'] }).toEqual({ wanted: undefined, status: 202, type: ['application/json'] });
  });

  it('gives a header of the variable the place of one that is set or of the content type, in any case, and none that frame the answer', async () => {
    const more = { 'content-type': 'application/json', LOCATION: '/b', 'Content-Length': '1', 'transfer-encoding': 'gzip', 'content-encoding': 'gzip', Connection: 'upgrade', 'set-cookie': '[redacted]', 'X-None': null, 'X-Empty': [] };
    const { status, headers, body } = await answered({ responseHeaders: { Location: '/a' }, responseHeadersVariable: 'more' }, { variables: { more } });
    expect({ status, body, type: headers['content-type'], location: headers['location'] }).toEqual({ status: 200, body: 'body', type: ['application/json'], location: ['/b'] });
    expect(Object.keys(headers)).not.toEqual(expect.arrayContaining(['content-encoding']));
    expect(headers).not.toHaveProperty('set-cookie');
    expect(headers).not.toHaveProperty('x-none');
    expect(headers).not.toHaveProperty('x-empty');
  });

  it.each([
    [{ status: 422 }, { status: 422, body: 'body', location: ['/orders/7'] }],
    [{ status: 201 }, { status: 503, body: '', location: undefined }],
    [{}, { status: 503, body: '', location: undefined }],
  ])('to a message that failed never says that it succeeded: %j', async (set, expected) => {
    const { status, body, headers } = await answered({ ...FILLED, errorStatusCode: 503 }, { status: 'ERROR', variables: { orderId: 7, ...set } });
    expect({ status, body, location: headers['location'] }).toEqual(expected);
  });

  it('is the error status when the pipeline did not take the message', async () => {
    expect(await answered({ ...FILLED, errorStatusCode: 503 }, new Error('no database'))).toMatchObject({ status: 503, body: '' });
  });

  it.each([
    ['a line break that would start another header', { orderId: '7\r\nSet-Cookie: a=b' }, 'The header Location holds a line break'],
    ['a line break in one of a list', { more: { 'X-A': ['a', 'b\nX-B: c'] } }, 'The header X-A holds a line break'],
    ['a character that no header has', { orderId: '→' }, 'The header Location holds a line break or another character'],
    ['a name with a line break', { more: { 'X-A: secret\r\nX-B': 'a' } }, 'responseHeadersVariable holds a name that no header can have'],
    ['an object for a value', { more: { 'X-A': { b: 1 } } }, 'The header X-A holds an object'],
    ['a text for the map of headers', { more: 'X-A: secret' }, 'holds no map of header names'],
    ['a status that is none', { status: 'created' }, 'responseStatusCode was filled with something other than a status'],
    ['an informational status', { status: 100 }, 'responseStatusCode was filled with something other than a status'],
    ['a status out of range', { status: '2000' }, 'responseStatusCode was filled with something other than a status'],
  ])('is the error status, with nothing of it sent, for %s', async (_what, variables, problem) => {
    const answer = await answered({ ...FILLED, errorStatusCode: 503 }, { variables: { orderId: 7, ...variables } });

    expect(answer).toMatchObject({ status: 503, body: '' });
    expect(Object.keys(answer.headers).sort()).toEqual(['connection', 'content-type', 'date', 'transfer-encoding']);
    expect(answer.errors).toEqual([{ obj: { messageId: 9, problem: expect.stringContaining(problem) as string }, msg: expect.any(String) as string }]);
    expect(JSON.stringify(answer.errors)).not.toMatch(/secret|a=b/);
  });
});
