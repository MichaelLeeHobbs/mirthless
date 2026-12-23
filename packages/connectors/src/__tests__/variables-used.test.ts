// Crash recovery does not send to a destination that names a variable the message's variables
// were not kept for, so a name missing from `variablesUsed` is data sent wrong and read as SENT (#390).

import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { variableNames, type ConnectorMessage, type ConnectorResponse, type DestinationConnectorRuntime } from '../base.js';
import { AmqpDispatcher } from '../amqp/amqp-dispatcher.js';
import { ChannelDispatcher } from '../channel/channel-dispatcher.js';
import { DatabaseDispatcher, type DatabaseDispatcherConfig } from '../database/database-dispatcher.js';
import type { DatabasePool } from '../database/connection-pool.js';
import { DATABASE_VENDOR } from '../database/database-vendor.js';
import { HttpDispatcher } from '../http/http-dispatcher.js';
import { JavaScriptDispatcher, type DestScriptRunner } from '../javascript/javascript-dispatcher.js';
import { KafkaDispatcher } from '../kafka/kafka-dispatcher.js';
import { SmtpDispatcher } from '../smtp/smtp-dispatcher.js';
import { createDestinationConnector } from '../registry.js';
import { FakeAmqpPublisher } from '../__fixtures__/fake-amqp.js';
import { FakeKafkaProducer } from '../__fixtures__/fake-kafka.js';
import { startPartner, type HttpPartner } from '../__fixtures__/http-partner.js';

const signal = (): AbortSignal => new AbortController().signal;

function message(overrides: Partial<ConnectorMessage> = {}): ConnectorMessage {
  return { channelId: 'c1', messageId: 7, metaDataId: 1, content: 'payload', dataType: 'RAW', ...overrides };
}

/** Variables that hold every name, and the names that were looked up. */
function recorded(): { readonly variables: Readonly<Record<string, unknown>>; readonly names: Set<string> } {
  const names = new Set<string>();
  const variables = new Proxy<Record<string, unknown>>({}, {
    getOwnPropertyDescriptor: (_target, name) => {
      names.add(String(name));
      return { value: 'v', configurable: true, enumerable: true, writable: true };
    },
    get: () => 'v',
  });
  return { variables, names };
}

let partner: HttpPartner | undefined;

afterEach(async () => {
  await partner?.close();
  partner = undefined;
});

describe('variableNames', () => {
  it('names each placeholder once, and none for an empty one', () => {
    expect(variableNames(['a ${x} ${ y }', '${x}${}', 'plain'])).toEqual(['x', 'y']);
  });
});

describe('variablesUsed names every variable that a send looks up', () => {
  const CASES: readonly (readonly [string, () => DestinationConnectorRuntime, readonly string[]])[] = [
    ['HTTP', (): DestinationConnectorRuntime => new HttpDispatcher({
      url: `${partner?.url ?? ''}/\${host}/\${path}`, method: 'POST', contentType: 'text/plain', responseTimeout: 1_000, maxResponseBytes: 1_000,
      headers: { trace: '${trace}', fixed: 'x' }, parameters: { mrn: '${mrn}', fixed: 'x' }, auth: { type: 'BASIC', username: '${u}', password: '${p}' },
      formParts: [{ name: '${field}', filename: '${file}', contentType: '${type}', content: '${part} ${msg}' }],
    }), ['host', 'path', 'trace', 'mrn', 'field', 'file', 'type', 'part']],
    ['Kafka', (): DestinationConnectorRuntime => new KafkaDispatcher({
      brokers: 'k:9092', clientId: '${c}', saslMechanism: 'NONE', saslUsername: '', saslPassword: '', topic: 't-${site}', messageKey: '${mrn}', headers: { trace: '${trace}' },
    }, () => new FakeKafkaProducer()), ['site', 'mrn', 'trace']],
    ['AMQP', (): DestinationConnectorRuntime => new AmqpDispatcher({
      host: 'r', port: 5672, vhost: '/', username: 'u', password: 'p', exchange: '${e}', routingKey: 'adt.${site}', headers: { trace: '${trace}' }, contentType: 'text/plain',
    }, async () => new FakeAmqpPublisher()), ['site', 'trace']],
    ['SMTP', (): DestinationConnectorRuntime => new SmtpDispatcher({
      host: 'h', port: 25, secure: false, requireTLS: false, from: '${from}@b', to: '${to}', cc: '${cc}', bcc: '${bcc}',
      subject: '${subject} ${messageId} ${from}', bodyTemplate: '${msg} ${body} ${channelId} ${metaDataId}', contentType: 'text/plain', attachContent: true,
      attachments: [{ filename: '${file}', content: '${attached} ${msg}', mimeType: '${m}' }],
    }, () => ({ sendMail: async () => ({ messageId: 'x', accepted: ['a'], rejected: [] }), close: () => undefined })), ['from', 'to', 'cc', 'bcc', 'subject', 'body', 'file', 'attached']],
    // A built-in name of the templates is a variable in an address.
    ['SMTP addresses', (): DestinationConnectorRuntime => new SmtpDispatcher({
      host: 'h', port: 25, secure: false, requireTLS: false, from: 'a@b', to: '${messageId}@b', cc: '', bcc: '', subject: '${messageId}', bodyTemplate: '', contentType: 'text/plain', attachContent: false,
    }, () => ({ sendMail: async () => ({ messageId: 'x', accepted: ['a'], rejected: [] }), close: () => undefined })), ['messageId']],
    ['Channel', (): DestinationConnectorRuntime => new ChannelDispatcher({ targetChannelId: '${target}', waitForResponse: false }), ['target']],
  ];

  // A queue would otherwise hold it for good: the stored variables are the same at each try (D-419).
  it.each(CASES.filter(([name]) => name !== 'Channel' && name !== 'SMTP addresses'))('%s sends nothing, and is not retried, when each holds half of a character', async (_name, create, expected) => {
    partner = await startPartner();
    const connector = create();
    await connector.onStart();

    const result = await connector.send(message({ variables: Object.fromEntries(expected.map((name) => [name, 'a\ud83d'])) }), signal());

    expect(result.value).toEqual({ status: 'ERROR', content: '', final: true, errorMessage: expect.stringContaining('half of a character (U+D83D)') });
    expect(partner.requests).toEqual([]);
  });

  it.each(CASES)('%s', async (_name, create, expected) => {
    partner = await startPartner();
    const connector = create();
    expect((await connector.onStart()).ok).toBe(true);
    const { variables, names } = recorded();

    expect((await connector.send(message({ variables }), signal())).ok).toBe(true);

    expect([...names].sort()).toEqual([...expected].sort());
    expect([...connector.variablesUsed(message())].sort()).toEqual([...expected].sort());
  });

  describe('Database', () => {
    const QUERY = 'INSERT INTO t VALUES (${mrn}, ${name}, ${content}, ${messageId}, ${channelId}, ${metaDataId}, ${dataType}, ${mrn}, ${dob})';

    async function sent(content: string, variables: Readonly<Record<string, unknown>>): Promise<{ readonly connector: DatabaseDispatcher; readonly response: ConnectorResponse | null }> {
      const pool = {
        create: async () => ({ ok: true, value: undefined, error: null }),
        query: async () => ({ ok: true, value: { rows: [], rowCount: 1 }, error: null }),
      } as unknown as DatabasePool;
      const config: DatabaseDispatcherConfig = {
        host: 'h', port: 1, database: 'd', username: 'u', password: 'p', query: QUERY, useTransaction: false, returnGeneratedKeys: false, vendor: DATABASE_VENDOR.MYSQL,
      };
      const connector = new DatabaseDispatcher(config, pool);
      await connector.onStart();
      return { connector, response: (await connector.send(message({ content, variables }), signal())).value };
    }

    it.each([
      ['text content', 'payload', ['mrn', 'name', 'dob']],
      ['JSON content that holds some of them', '{"name":"A","dob":null}', ['mrn']],
      ['JSON content that is a list', '["mrn"]', ['mrn', 'name', 'dob']],
    ])('%s', async (_what, content, expected) => {
      const { connector, response } = await sent(content, Object.fromEntries(expected.map((name) => [name, 'x'])));
      expect(response?.status).toBe('SENT');
      expect(connector.variablesUsed(message({ content }))).toEqual(expected);
      expect(connector.variablesUsed(message({ content, variables: { mrn: '1' } }))).toEqual(expected);
      for (const left of expected) {
        const without = await sent(content, Object.fromEntries(expected.filter((name) => name !== left).map((name) => [name, 'x'])));
        expect(without.response?.errorMessage).toContain(`\${${left}}`);
      }
    });

    it('a query without placeholders uses none', () => {
      const connector = createDestinationConnector('DATABASE', { host: 'h', port: 5432, database: 'd', username: 'u', password: 'p', query: 'SELECT 1' });
      expect(connector.variablesUsed(message())).toEqual([]);
    });
  });

  describe('JavaScript', () => {
    const runner: DestScriptRunner = () => Promise.reject(new Error('not run'));

    it('is what the engine found its script to read', () => {
      const connector = new JavaScriptDispatcher({ script: 'return $c("mrn");' });
      connector.setScriptRunner(runner, ['$c']);
      expect(connector.variablesUsed()).toEqual(['$c']);
      connector.setScriptRunner(runner, []);
      expect(connector.variablesUsed()).toEqual([]);
    });

    it('may be any when the engine did not say', () => {
      const connector = new JavaScriptDispatcher({ script: 'return 1;' });
      connector.setScriptRunner(runner);
      expect(connector.variablesUsed()).not.toEqual([]);
    });
  });
});

describe('every dispatcher', () => {
  const src = new URL('../', import.meta.url);
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((file) => /-dispatcher\.ts$/.test(file));

  it('is looked at', () => {
    expect(files).toHaveLength(12);
  });

  it.each(files)('%s names variables if it reads them', (file) => {
    const source = readFileSync(new URL(file.replaceAll('\\', '/'), src), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const reads = /\bfill(?:Variables|Address|Url)\(|\bmessage\.variables\b|\bDestScriptRunner\b/.test(source);
    const namesNone = /variablesUsed\([^)]*\): readonly string\[\] \{\s*return \[\];/.test(source);
    expect(namesNone).toBe(!reads);
  });
});
