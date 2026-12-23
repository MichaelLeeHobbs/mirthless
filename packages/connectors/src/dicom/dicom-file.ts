import { inflateRawSync } from 'node:zlib';
import { trimEndOf } from '@galvanigraph/core-util';

// The bytes of a DICOM file (PS3.10): its file meta information and its dataset, which is kept as
// it is. The library's own reader and writer rewrite a dataset and leave out what they do not know
// (private attributes), so nothing on its way through goes by them (#410, D-354).

const PREAMBLE_BYTES = 128;
const MAGIC = 'DICM';
const CUT_SHORT = 'The dataset is cut short';
const META_GROUP = 0x0002;
const TRANSFER_SYNTAX = 0x0010;
const DEFLATED = '1.2.840.10008.1.2.1.99';
const IMPLICIT_LITTLE_ENDIAN = '1.2.840.10008.1.2';
const EXPLICIT_BIG_ENDIAN = '1.2.840.10008.1.2.2';
const IMAGE_GROUP = 0x0008;
const SOP_CLASS_UID = 0x0016;
const SOP_INSTANCE_UID = 0x0018;

/** PS3.5 7.1.2: these value representations have a four-byte length after two reserved bytes. */
const LONG_VRS: ReadonlySet<string> = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV']);
const SHORT_VRS: ReadonlySet<string> = new Set([
  'AE', 'AS', 'AT', 'CS', 'DA', 'DS', 'DT', 'FD', 'FL', 'IS', 'LO', 'LT', 'PN', 'SH', 'SL', 'SS', 'ST', 'TM', 'UI', 'UL', 'US',
]);

/** PS3.5 9.1. */
export const MAX_UID_LENGTH = 64;

export interface DicomFile {
  readonly transferSyntax: string;
  /** The dataset as its transfer syntax encodes it: what a C-STORE sends. */
  readonly dataset: Buffer;
}

interface ElementHeader {
  readonly group: number;
  readonly element: number;
  readonly vr: string;
  readonly length: number;
  /** Where the value starts. */
  readonly start: number;
}

const ITEM_GROUP = 0xfffe;
const ITEM = 0xe000;
const ITEM_END = 0xe00d;
const SEQUENCE_END = 0xe0dd;
const UNDEFINED_LENGTH = 0xffffffff;

/** One element's header in explicit VR. */
function explicitHeader(bytes: Buffer, at: number, order: 'LE' | 'BE' = 'LE'): ElementHeader {
  const uint16 = (offset: number): number => bytes[`readUInt16${order}`](at + offset);
  const uint32 = (offset: number): number => bytes[`readUInt32${order}`](at + offset);
  if (at + 8 > bytes.length) throw new Error(CUT_SHORT);
  const group = uint16(0);
  const element = uint16(2);
  // Items and delimiters have no value representation.
  if (group === ITEM_GROUP) return { group, element, vr: '', length: uint32(4), start: at + 8 };
  const vr = bytes.toString('latin1', at + 4, at + 6);
  if (LONG_VRS.has(vr)) {
    if (at + 12 > bytes.length) throw new Error(CUT_SHORT);
    return { group, element, vr, length: uint32(8), start: at + 12 };
  }
  // Without knowing the VR, the size of its length is a guess, and a wrong one reads a value as elements.
  if (!SHORT_VRS.has(vr)) throw new Error('The dataset has an element of an unknown value representation');
  return { group, element, vr, length: uint16(6), start: at + 8 };
}

/** One element's header in implicit VR little endian. */
function implicitHeader(bytes: Buffer, at: number): ElementHeader {
  if (at + 8 > bytes.length) throw new Error(CUT_SHORT);
  return { group: bytes.readUInt16LE(at), element: bytes.readUInt16LE(at + 2), vr: '', length: bytes.readUInt32LE(at + 4), start: at + 8 };
}

type ReadHeader = (bytes: Buffer, at: number) => ElementHeader;

/**
 * The end of a sequence of undefined length whose content starts here. That of a sequence of unknown
 * VR is implicit VR little endian, whatever the dataset is (PS3.5 6.2.2).
 */
function endOfSequence(bytes: Buffer, start: number, read: ReadHeader): number {
  let at = start;
  // Counted, not kept in a list: a hostile dataset can nest as deep as it is long.
  let depth = 1;
  /** The depth at which a sequence of unknown VR began, or 0 outside of one. */
  let unknownFrom = 0;
  while (depth > 0) {
    const { group, element, vr, length, start: value } = (unknownFrom > 0 ? implicitHeader : read)(bytes, at);
    at = value;
    if (group === ITEM_GROUP && (element === ITEM_END || element === SEQUENCE_END)) {
      if (depth === unknownFrom) unknownFrom = 0;
      depth -= 1;
    } else if (length === UNDEFINED_LENGTH) {
      depth += 1;
      if (vr === 'UN' && unknownFrom === 0) unknownFrom = depth;
    } else at += length;
  }
  return at;
}

function text(bytes: Buffer): string {
  return trimEndOf(bytes.toString('latin1'), '\0 ');
}

/** Far more than a dataset worth deflating; what a hostile one may grow to. */
const MAX_INFLATED_BYTES = 256 * 1024 * 1024;

/** The dataset as a reader of its elements needs it: one transfer syntax deflates the whole of it. */
export function readableDataset(dataset: Buffer, transferSyntax: string): Buffer {
  return transferSyntax === DEFLATED ? inflateRawSync(dataset, { maxOutputLength: MAX_INFLATED_BYTES }) : dataset;
}

function headerReader(transferSyntax: string): ReadHeader {
  if (transferSyntax === IMPLICIT_LITTLE_ENDIAN) return implicitHeader;
  return (bytes, at) => explicitHeader(bytes, at, transferSyntax === EXPLICIT_BIG_ENDIAN ? 'BE' : 'LE');
}

export interface ImageUids {
  readonly sopClass: string;
  readonly sopInstance: string;
}

/**
 * The UIDs an image is known by, as its dataset holds them but for the padding. The library's
 * reader drops every character a UID may not hold, and so names another image (#565).
 * Takes what `readableDataset` gives.
 */
export function imageUids(bytes: Buffer, transferSyntax: string): ImageUids {
  const read = headerReader(transferSyntax);
  const found = new Map<number, string>();
  for (let at = 0; at < bytes.length && found.size < 2;) {
    const { group, element, vr, length, start } = read(bytes, at);
    at = length === UNDEFINED_LENGTH ? endOfSequence(bytes, start, vr === 'UN' ? implicitHeader : read) : start + length;
    if (at > bytes.length) throw new Error(CUT_SHORT);
    if (group === IMAGE_GROUP && (element === SOP_CLASS_UID || element === SOP_INSTANCE_UID)) found.set(element, text(bytes.subarray(start, at)));
  }
  const sopClass = found.get(SOP_CLASS_UID) ?? '';
  const sopInstance = found.get(SOP_INSTANCE_UID) ?? '';
  if (sopClass === '' || sopInstance === '') throw new Error('The dataset has no SOP Class UID or no SOP Instance UID');
  return { sopClass, sopInstance };
}

/** Whether a dataset starts with elements that belong in a file's header, in either byte order. */
export function startsWithFileMeta(dataset: Buffer): boolean {
  return dataset.length >= 2 && (dataset.readUInt16LE(0) === META_GROUP || dataset.readUInt16BE(0) === META_GROUP);
}

/** Read a DICOM file, or throw when it is not one. */
export function readDicomFile(file: Buffer): DicomFile {
  if (file.length < PREAMBLE_BYTES + 4 || file.toString('latin1', PREAMBLE_BYTES, PREAMBLE_BYTES + 4) !== MAGIC) {
    throw new Error('Not a DICOM file: no DICM after the preamble');
  }
  let transferSyntax = '';
  let at = PREAMBLE_BYTES + 4;
  while (at + 8 <= file.length && file.readUInt16LE(at) === META_GROUP) {
    const header = explicitHeader(file, at);
    const end = header.start + header.length;
    if (end > file.length) throw new Error('Not a DICOM file: its file meta information is cut short');
    if (header.element === TRANSFER_SYNTAX) transferSyntax = text(file.subarray(header.start, end));
    at = end;
  }
  if (transferSyntax === '') throw new Error('Not a DICOM file: its file meta information names no transfer syntax');
  return { transferSyntax, dataset: file.subarray(at) };
}

function metaElement(element: number, vr: string, value: Buffer): Buffer {
  const long = LONG_VRS.has(vr);
  const header = Buffer.alloc(long ? 12 : 8);
  header.writeUInt16LE(META_GROUP, 0);
  header.writeUInt16LE(element, 2);
  header.write(vr, 4, 'latin1');
  if (long) header.writeUInt32LE(value.length, 8);
  else header.writeUInt16LE(value.length, 6);
  return Buffer.concat([header, value]);
}

/** Values have an even length (PS3.5 6.2): a UID is padded with a null, text with a space. */
function padded(value: string, pad: string): Buffer {
  return Buffer.from(value.length % 2 === 0 ? value : value + pad, 'latin1');
}

/** The bytes before the dataset: preamble, magic and file meta information. */
export function fileHeader(meta: {
  readonly sopClass: string;
  readonly sopInstance: string;
  readonly transferSyntax: string;
  readonly implementationClass: string;
  readonly implementationVersion: string;
}): Buffer {
  const elements = Buffer.concat([
    metaElement(0x0001, 'OB', Buffer.from([0, 1])),
    metaElement(0x0002, 'UI', padded(meta.sopClass, '\0')),
    metaElement(0x0003, 'UI', padded(meta.sopInstance, '\0')),
    metaElement(TRANSFER_SYNTAX, 'UI', padded(meta.transferSyntax, '\0')),
    metaElement(0x0012, 'UI', padded(meta.implementationClass, '\0')),
    metaElement(0x0013, 'SH', padded(meta.implementationVersion, ' ')),
  ]);
  const groupLength = Buffer.alloc(4);
  groupLength.writeUInt32LE(elements.length);
  return Buffer.concat([Buffer.alloc(PREAMBLE_BYTES), Buffer.from(MAGIC, 'latin1'), metaElement(0x0000, 'UL', groupLength), elements]);
}

function implicitHeaderOf(group: number, element: number, length: number): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt16LE(group, 0);
  header.writeUInt16LE(element, 2);
  header.writeUInt32LE(length, 4);
  return header;
}

interface Container {
  /** Where one of a defined length ends; Infinity for one that a delimiter ends. */
  readonly end: number;
  /** The nearest end of it and of what holds it: what is in it ends by then. */
  readonly within: number;
  readonly delimiter: number;
}

/** A dataset in explicit VR little endian, in implicit VR little endian: the same elements and values. */
export function explicitToImplicit(dataset: Buffer): Buffer {
  const out: Buffer[] = [];
  const open: Container[] = [];
  let at = 0;
  for (;;) {
    // A container's length changes with its headers, so each is ended by a delimiter instead.
    while ((open.at(-1)?.end ?? Infinity) <= at) {
      out.push(implicitHeaderOf(ITEM_GROUP, open.pop()?.delimiter ?? ITEM_END, 0));
    }
    if (at >= dataset.length) break;
    const { group, element, vr, length, start } = explicitHeader(dataset, at);
    const isItem = group === ITEM_GROUP;
    const within = open.at(-1)?.within ?? dataset.length;
    if (isItem && element !== ITEM) {
      const ended = open.pop();
      if (ended?.delimiter !== element || ended.end !== Infinity) throw new Error('The dataset has a delimiter that ends nothing');
      out.push(implicitHeaderOf(group, element, 0));
      at = start;
    } else if (length !== 0 && (isItem || vr === 'SQ')) {
      const end = length === UNDEFINED_LENGTH ? Infinity : start + length;
      if (end !== Infinity && end > within) throw new Error(CUT_SHORT);
      open.push({ end, within: Math.min(end, within), delimiter: isItem ? ITEM_END : SEQUENCE_END });
      out.push(implicitHeaderOf(group, element, UNDEFINED_LENGTH));
      at = start;
    } else {
      const end = length === UNDEFINED_LENGTH ? unknownEnd(dataset, start, vr) : start + length;
      if (end > within) throw new Error(CUT_SHORT);
      // A group length counts the bytes of explicit VR headers.
      if (element !== 0x0000 || vr !== 'UL' || length !== 4) out.push(implicitHeaderOf(group, element, length), dataset.subarray(start, end));
      at = end;
    }
  }
  if (open.length > 0) throw new Error(CUT_SHORT);
  return Buffer.concat(out);
}

function unknownEnd(dataset: Buffer, start: number, vr: string): number {
  if (vr !== 'UN') throw new Error('The pixel data is compressed');
  return endOfSequence(dataset, start, implicitHeader);
}
