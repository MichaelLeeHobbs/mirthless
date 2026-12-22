import { connect } from 'node:net';

const ANSWER_WAIT_MS = 15_000;

/** For a test of {@link postUnfinishedBody}, so that a miss says what waited. */
export const UNFINISHED_BODY_TEST_MS = ANSWER_WAIT_MS + 5_000;

/**
 * POST a chunked body that never ends and read the answer's status line. A body
 * parser in front of what answers would wait for the end forever.
 *
 * Only 8 KB, which the server reads off the socket unasked: streaming more left
 * unread bytes, and the reset on close could beat the answer to the client (#254, #507).
 * A reset after the status line is still taken as the answer.
 */
export function postUnfinishedBody(base: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(base);
    const socket = connect(Number(port), hostname);
    let received = '';
    let settled = false;
    const finish = (outcome: number | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (typeof outcome === 'number') resolve(outcome); else reject(outcome);
    };
    const timer = setTimeout(() => { finish(new Error(`no answer within ${String(ANSWER_WAIT_MS)} ms: something waited for the body's end`)); }, ANSWER_WAIT_MS);
    const statusLine = (): RegExpExecArray | null => /^HTTP\/1\.1 (\d{3}) /.exec(received);
    socket.setEncoding('latin1');
    socket.on('data', (data: string) => {
      received += data;
      const match = statusLine();
      if (match) finish(Number(match[1]));
    });
    socket.on('error', (err) => { finish(err); });
    socket.on('close', () => { finish(new Error(`connection closed before a status line; got ${JSON.stringify(received)}`)); });
    const prefix = ' '.repeat(8 * 1024);
    socket.write(
      `POST ${path} HTTP/1.1\r\nhost: ${hostname}\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n`
      + `${prefix.length.toString(16)}\r\n${prefix}\r\n`,
    );
  });
}
