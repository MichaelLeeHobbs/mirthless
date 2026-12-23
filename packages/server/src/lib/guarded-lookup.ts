import * as dns from 'node:dns';
import type { LookupFunction } from 'node:net';

/**
 * A socket connects to the very addresses that were checked: no second lookup, so a name cannot lead to another one in between.
 * One refused address refuses the name.
 */
export function guardedLookup(isRefused: (address: string) => boolean, refusal: (hostname: string) => Error): LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) { callback(err, '', 0); return; }
      const [first] = addresses;
      if (first === undefined || addresses.some(({ address }) => isRefused(address))) {
        callback(refusal(hostname), '', 0);
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, first.address, first.family);
    });
  };
}
