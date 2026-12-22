import dns from 'node:dns';
import { vi } from 'vitest';

/** Every host name has these addresses, of this machine, until the end of the block it is declared in with `using`. */
export function allNamesAreLocal(addresses: readonly dns.LookupAddress[] = [{ address: '127.0.0.1', family: 4 }]): Disposable {
  const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((_host: string, _options: unknown, done: (err: null, found: readonly dns.LookupAddress[]) => void) => {
    setImmediate(done, null, addresses);
  }) as unknown as typeof dns.lookup);
  return { [Symbol.dispose]: () => { lookup.mockRestore(); } };
}
