import pkg from 'dcmjs-dimse';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../library-setup.js';

const { Dataset, constants: { TransferSyntax } } = pkg;

function element(tag: readonly [number, number], vr: string, value: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt16LE(tag[0], 0);
  header.writeUInt16LE(tag[1], 2);
  header.write(vr, 4, 'latin1');
  header.writeUInt16LE(value.length, 6);
  return Buffer.concat([header, value]);
}

function patientName(characterSet: string | null, name: readonly number[]): string {
  const set = characterSet === null ? [] : [element([0x0008, 0x0005], 'CS', Buffer.from(characterSet))];
  const dataset = new Dataset(Buffer.concat([...set, element([0x0010, 0x0010], 'PN', Buffer.from(name))]), TransferSyntax.ExplicitVRLittleEndian);
  return JSON.stringify(dataset.getElement('PatientName'));
}

describe('the text of a dataset, whatever the TextDecoder of this Node does (#427)', () => {
  const Real = globalThis.TextDecoder;
  /** As Node 24.0 to 24.13. */
  class Latin1 extends Real {
    override decode(...args: Parameters<InstanceType<typeof Real>['decode']>): string {
      const view = args[0] as DataView;
      return this.encoding === 'windows-1252' ? Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString('latin1') : super.decode(...args);
    }
  }

  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([['this Node', Real], ['a Node that reads latin1 as ISO 8859-1', Latin1]])('is the same on %s', (_node, Decoder) => {
    vi.stubGlobal('TextDecoder', Decoder);

    expect(patientName('ISO_IR 100', [0x93, 0x4d, 0xfc, 0x94])).toContain('\u201cM\u00fc\u201d');
    expect(patientName(null, [0x93, 0x4d, 0xfc, 0x94])).toContain('\u201cM\u00fc\u201d');
    expect(patientName('ISO_IR 192', [...Buffer.from('M\u00fcx')])).toContain('M\u00fcx');
    expect(patientName('ISO_IR 166', [0xa1, 0x41])).toContain('\u0e01A');
  });
});
