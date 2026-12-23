// What the DICOM libraries do for every image, set once: how they log, and how they read text.
//
// The connector reports failures itself. At info dcmjs-dimse prints every association, and at warn
// the dcmjs it runs on prints values, such as a UID that it cuts short (#321).

import { createRequire } from 'node:module';
import pkg from 'dcmjs-dimse';
import { lenientDecoder } from '../encoding.js';

interface LibraryLog {
  setLevel(level: 'error' | 'silent'): void;
  getLogger(name: string): LibraryLog;
}

pkg.log.setLevel('warn');

// Its own copy, whatever other version is installed.
const requireOfDimse = createRequire(createRequire(import.meta.url).resolve('dcmjs-dimse'));
const dcmjs = requireOfDimse('dcmjs') as { readonly log: LibraryLog; readonly data: { readonly ReadBufferStream: { readonly prototype: object } } };
dcmjs.log.setLevel('error');
// Prints bytes of a dataset it cannot read as a value representation and a length.
dcmjs.log.getLogger('validation.dcmjs').setLevel('silent');

const ours = new WeakMap<object, { readonly decode: (view: ArrayBufferView) => string }>();

/**
 * It makes a `TextDecoder` for the character set a dataset names and sets it here, and that one reads some
 * sets differently by Node version (D-484). ISO_IR 100 is among them: the bytes 0x80 to 0x9F, which that set
 * gives no character, are read as Windows-1252, whose quotes and dashes some senders put there.
 */
Object.defineProperty(dcmjs.data.ReadBufferStream.prototype, 'decoder', {
  configurable: true,
  get(this: object) { return ours.get(this); },
  set(this: object, theirs: { readonly encoding: string }) {
    const decode = lenientDecoder(theirs.encoding, false);
    ours.set(this, { decode: (view) => decode(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)) });
  },
});
