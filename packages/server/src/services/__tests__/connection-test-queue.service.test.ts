// testKafkaConnection and testAmqpConnection run against real brokers in the
// connectors integration suite, so they are replaced here.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { errorInfo } from '@galvanigraph/core-util';
import { QueryError } from '../../lib/query-error.js';
import { ServiceError } from '../../lib/service-error.js';

const mockGetMaterialById = vi.fn();
vi.mock('../certificate.service.js', () => ({
  CertificateService: { getMaterialById: (...args: unknown[]) => mockGetMaterialById(...args) },
}));

const mockDnsLookup = vi.fn(async (..._args: unknown[]) => [{ address: '93.184.216.34', family: 4 }]);
vi.mock('node:dns/promises', () => ({
  lookup: (...args: unknown[]) => mockDnsLookup(...args),
}));

const mockTestKafka = vi.fn();
const mockTestAmqp = vi.fn();
vi.mock('@galvanigraph/connectors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@galvanigraph/connectors')>()),
  testKafkaConnection: (...args: unknown[]) => mockTestKafka(...args),
  testAmqpConnection: (...args: unknown[]) => mockTestAmqp(...args),
}));

const { ConnectionTestService } = await import('../connection-test.service.js');

beforeEach(() => {
  vi.clearAllMocks();
  mockTestKafka.mockResolvedValue('Connected to Kafka cluster c1');
  mockTestAmqp.mockResolvedValue('Connected to rabbit:5672');
});

describe('KAFKA', () => {
  const source = { brokers: 'kafka-1.example.com:9093,kafka-2.example.com:9093', topic: 'adt', groupId: 'g' };

  it('checks the brokers and the source topic, and reports success', async () => {
    const result = await ConnectionTestService.testConnection('KAFKA', 'SOURCE', source);
    expect(result.ok && result.value.success).toBe(true);
    expect(mockDnsLookup).toHaveBeenCalledTimes(2);
    expect(mockTestKafka).toHaveBeenCalledWith(expect.objectContaining({ brokers: source.brokers, tls: undefined }), 'adt');
  });

  it('skips the topic check for a destination whose topic varies per message', async () => {
    await ConnectionTestService.testConnection('KAFKA', 'DESTINATION', { brokers: 'k.example.com:9092', topic: 'out-${site}' });
    expect(mockTestKafka).toHaveBeenCalledWith(expect.anything(), undefined);
  });

  it('passes resolved PEM, not certificate ids, when TLS is on', async () => {
    mockGetMaterialById.mockResolvedValueOnce({ ok: true, value: { certificatePem: 'CA-PEM', privateKeyPem: null }, error: null });
    await ConnectionTestService.testConnection('KAFKA', 'SOURCE', { ...source, useTls: true, tls: { caCertId: '00000000-0000-4000-8000-0000000000ca' } });
    expect(mockTestKafka.mock.calls[0]?.[0]).toMatchObject({ tls: { ca: 'CA-PEM', rejectUnauthorized: true } });
  });

  it('reaches brokers on a private network (D-262)', async () => {
    const result = await ConnectionTestService.testConnection('KAFKA', 'SOURCE', { ...source, brokers: '10.0.0.5:9093,192.168.1.20:9093' });
    expect(result.ok && result.value.success).toBe(true);
    expect(mockTestKafka).toHaveBeenCalledOnce();
  });

  it('blocks a broker on a reserved address, even when it is not the first', async () => {
    const result = await ConnectionTestService.testConnection('KAFKA', 'SOURCE', { ...source, brokers: 'kafka-1.example.com:9093,169.254.169.254:9093' });
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('169.254.169.254');
    expect(mockTestKafka).not.toHaveBeenCalled();
  });

  it('rejects invalid properties before connecting', async () => {
    const result = await ConnectionTestService.testConnection('KAFKA', 'SOURCE', { brokers: 'k.example.com:9092', topic: 'adt' });
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('groupId');
    expect(mockTestKafka).not.toHaveBeenCalled();
  });

  it('reports a broker failure as a failed test, not an error', async () => {
    mockTestKafka.mockRejectedValueOnce(new Error('SASL authentication failed'));
    const result = await ConnectionTestService.testConnection('KAFKA', 'SOURCE', source);
    expect(result.ok).toBe(true);
    expect(result.value).toMatchObject({ success: false, message: 'Kafka connection failed: SASL authentication failed' });
  });
});

describe('AMQP', () => {
  it('checks the source queue', async () => {
    const result = await ConnectionTestService.testConnection('AMQP', 'SOURCE', { host: 'rabbit.example.com', queue: 'adt' });
    expect(result.ok && result.value.success).toBe(true);
    expect(mockTestAmqp).toHaveBeenCalledWith(expect.objectContaining({ host: 'rabbit.example.com', port: 5672 }), { queue: 'adt' });
  });

  it('checks the destination exchange', async () => {
    await ConnectionTestService.testConnection('AMQP', 'DESTINATION', { host: 'rabbit.example.com', exchange: 'hl7', routingKey: 'x' });
    expect(mockTestAmqp).toHaveBeenCalledWith(expect.anything(), { exchange: 'hl7' });
  });

  it('blocks a broker on a loopback address', async () => {
    const result = await ConnectionTestService.testConnection('AMQP', 'SOURCE', { host: '127.0.0.1', queue: 'adt' });
    expect(result.ok).toBe(false);
    expect(mockTestAmqp).not.toHaveBeenCalled();
  });

  it('reports a missing queue as a failed test', async () => {
    mockTestAmqp.mockRejectedValueOnce(new Error('NOT_FOUND - no queue \'adt\''));
    const result = await ConnectionTestService.testConnection('AMQP', 'SOURCE', { host: 'rabbit.example.com', queue: 'adt' });
    expect(result.value).toMatchObject({ success: false });
    expect(result.value?.message).toContain('no queue');
  });

  it('tests with the certificates it deploys with', async () => {
    mockGetMaterialById.mockResolvedValue({ ok: true, value: { certificatePem: 'CA-PEM', privateKeyPem: null }, error: null });
    await ConnectionTestService.testConnection('AMQP', 'SOURCE', { host: 'rabbit.example.com', queue: 'adt', useTls: true, tls: { caCertId: '00000000-0000-4000-8000-0000000000ca' } });
    expect(mockTestAmqp.mock.calls[0]?.[0]).toMatchObject({ tls: { ca: 'CA-PEM', rejectUnauthorized: true } });
  });

  it('fails loud when a referenced certificate cannot be resolved', async () => {
    mockGetMaterialById.mockResolvedValueOnce({ ok: false, value: null, error: new ServiceError('NOT_FOUND', 'Certificate 00000000-0000-4000-8000-0000000000ca not found') });
    const result = await ConnectionTestService.testConnection('AMQP', 'SOURCE', { host: 'rabbit.example.com', queue: 'adt', useTls: true, tls: { caCertId: '00000000-0000-4000-8000-0000000000ca' } });
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('00000000-0000-4000-8000-0000000000ca');
  });

  it('blames the server, not the settings, for a certificate that the database could not read (#688)', async () => {
    const failed = new QueryError('select "id" from "certificates"', new Error('timeout'));
    mockGetMaterialById.mockResolvedValueOnce({ ok: false, value: null, error: failed });
    const result = await ConnectionTestService.testConnection('AMQP', 'SOURCE', { host: 'rabbit.example.com', queue: 'adt', useTls: true, tls: { caCertId: '00000000-0000-4000-8000-0000000000ca' } });
    expect(result.error).toMatchObject({ name: 'ServiceError', code: 'INTERNAL', message: 'The certificates could not be read' });
    expect(errorInfo(result.error)).toMatchObject({ statement: 'select "id" from "certificates"' });
    expect(mockTestAmqp).not.toHaveBeenCalled();
  });
});
