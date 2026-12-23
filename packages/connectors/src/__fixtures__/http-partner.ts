import * as http from 'node:http';
import * as https from 'node:https';
import type { AddressInfo } from 'node:net';
import { TEST_CERT_PEM, TEST_KEY_PEM } from './tls-certs.js';

export interface ReceivedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
  readonly bytes: Buffer;
}

export interface HttpPartner {
  readonly url: string;
  readonly requests: readonly ReceivedRequest[];
  readonly close: () => Promise<void>;
}

export interface PartnerAnswer {
  readonly status?: number;
  readonly statusText?: string;
  readonly headers?: http.OutgoingHttpHeaders;
  readonly body?: string | Uint8Array;
}

/** An HTTP or HTTPS server for a destination to send to, on a port of its own. It keeps what it gets, and answers it each time the same. */
export async function startPartner(answer: PartnerAnswer | ((res: http.ServerResponse) => void) = {}, { secure = false, requestCert = false } = {}): Promise<HttpPartner> {
  const requests: ReceivedRequest[] = [];
  const take: http.RequestListener = (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    req.on('end', () => {
      const bytes = Buffer.concat(chunks);
      requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: bytes.toString(), bytes });
      if (typeof answer === 'function') {
        answer(res);
        return;
      }
      res.writeHead(answer.status ?? 200, answer.statusText ?? http.STATUS_CODES[answer.status ?? 200] ?? '', answer.headers);
      res.end(answer.body ?? 'ok');
    });
  };
  const server = secure ? https.createServer({ cert: TEST_CERT_PEM, key: TEST_KEY_PEM, requestCert, rejectUnauthorized: false }, take) : http.createServer(take);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return {
    url: `${secure ? 'https' : 'http'}://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    requests,
    close: async (): Promise<void> => {
      const closed = new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
      server.closeAllConnections();
      await closed;
    },
  };
}
