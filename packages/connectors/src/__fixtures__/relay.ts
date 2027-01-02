import * as net from 'node:net';

interface Relay {
  readonly port: number;
  /** From now on neither side hears from the other, as of a partner whose machine hangs. */
  freeze(): void;
  /** From now on what a client sends does not arrive, and it still hears from its partner. */
  holdClients(): void;
  heldBytes(): number;
  /** What the clients got from the partner, all connections together. */
  answeredBytes(): number;
  /** That have not closed, or ended their side. */
  openClients(): number;
  close(): void;
}

/**
 * A way to a partner that a test can break. With `answerLimit`, a connection that got about so many bytes from the partner
 * gets nothing more and stays open, and the partner is not read either, so it does not go on sending.
 */
export async function startRelay(target: { readonly host: string; readonly port: number }, answerLimit = Infinity): Promise<Relay> {
  const clients = new Set<net.Socket>();
  const partners = new Set<net.Socket>();
  let frozen = false;
  let holding = false;
  let held = 0;
  let answered = 0;
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const partner = net.connect(target.port, target.host);
    clients.add(client);
    partners.add(partner);
    client.on('close', () => { clients.delete(client); });
    client.on('error', () => undefined);
    partner.on('error', () => undefined);
    client.on('data', (data) => {
      if (holding) held += data.length;
      else if (!frozen) partner.write(data);
    });
    partner.on('data', (data) => {
      if (frozen) return;
      client.write(data);
      answered += data.length;
      if (partner.bytesRead >= answerLimit) partner.pause();
    });
    client.on('end', () => {
      clients.delete(client);
      if (!frozen) partner.end();
    });
    partner.on('close', () => { if (!frozen) client.destroy(); });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return {
    port: (server.address() as net.AddressInfo).port,
    freeze: () => { frozen = true; },
    holdClients: () => { holding = true; },
    heldBytes: () => held,
    answeredBytes: () => answered,
    openClients: () => clients.size,
    close: () => {
      for (const socket of [...clients, ...partners]) socket.destroy();
      server.close();
    },
  };
}
