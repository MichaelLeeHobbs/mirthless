import * as fs from 'node:fs/promises';
import pkg from 'dcmjs-dimse';
import { UnsendableError } from '../base.js';
import { isMissing } from '../file/file-roots.js';
import { explicitToImplicit, imageUids, MAX_UID_LENGTH, readableDataset, readDicomFile } from './dicom-file.js';
import { fileHash, withoutPath } from './image-path.js';

const { Dataset, constants } = pkg;
const { TransferSyntax } = constants;

/** The library cuts a longer one in the C-STORE command, and drops the characters a UID may not hold, so the command would name another instance than the dataset does (#482, #565). */
function checkUid(name: string, uid: string): void {
  if (/[^0-9.]/.test(uid)) throw new UnsendableError(`The image's ${name} holds other characters than digits and dots; the image was not sent`);
  if (uid.length <= MAX_UID_LENGTH) return;
  throw new UnsendableError(`The image's ${name} is longer than the ${String(MAX_UID_LENGTH)} characters DICOM allows; the image was not sent`);
}

/**
 * A stored file's dataset, for a C-STORE that sends exactly its bytes. The library encodes a dataset
 * it has read, which loses what it does not know and rewrites numbers, so this one is never read.
 */
export class StoredDataset extends Dataset {
  private constructor(private readonly bytes: Buffer, transferSyntax: string, uids: Readonly<Record<string, unknown>>) {
    super(uids, transferSyntax);
  }

  static async ofFile(filePath: string): Promise<StoredDataset> {
    const bytes = await fs.readFile(filePath).catch((err: unknown) => {
      const gone = isMissing(err) ? '. It was removed, or its folder is out of reach. Put it back, or delete the message when it waits on a queue: it can hold up the messages behind it. An image out of reach may be deleted with its message once its folder is back' : '';
      throw new Error(`DICOM file ${fileHash(filePath)} cannot be read: ${withoutPath(err, []).message}${gone}`);
    });
    const { dataset, transferSyntax } = readDicomFile(bytes);
    const { sopClass, sopInstance } = imageUids(readableDataset(dataset, transferSyntax), transferSyntax);
    checkUid('SOP Class UID', sopClass);
    checkUid('SOP Instance UID', sopInstance);
    return new StoredDataset(dataset, transferSyntax, { SOPClassUID: sopClass, SOPInstanceUID: sopInstance });
  }

  override getDenaturalizedDataset(): Buffer {
    return this.bytes;
  }

  /** What the library transcodes from. There is nothing to transcode, and without this it would send two elements as the image. */
  override getElements(): never {
    throw new Error('A stored image is not transcoded');
  }

  /** The same elements and values for an AE that takes only implicit VR, or null when they cannot be put so. */
  asImplicit(): StoredDataset | null {
    if (this.getTransferSyntaxUid() !== TransferSyntax.ExplicitVRLittleEndian) return null;
    const uids = { SOPClassUID: this.getElement('SOPClassUID'), SOPInstanceUID: this.getElement('SOPInstanceUID') };
    return new StoredDataset(explicitToImplicit(this.bytes), TransferSyntax.ImplicitVRLittleEndian, uids);
  }
}
