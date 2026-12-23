// The HL7 v2 messages that have to survive the engine (#344, D-657). All of it is made up: no name,
// number or text comes from a real message. A defect that the random messages find gets a message here.

const LF = '\n';
const CR = '\r';
const CRLF = '\r\n';

export interface CorpusMessage {
  readonly name: string;
  /** What this one covers that no other does. */
  readonly why: string;
  readonly segments: readonly string[];
  /** Between the segments. A carriage return without one. */
  readonly ending?: string;
  readonly before?: string;
  readonly after?: string;
  /** What the sender writes its bytes in. UTF-8 without one. */
  readonly charset?: 'latin1' | 'windows-1252';
  /** What a script reads or writes otherwise than one would think, with the issue or decision that says so. */
  readonly known?: string;
  /** The segments as the engine tells them apart, where those are not `segments`. */
  readonly readAs?: readonly string[];
}

export interface CorpusBatch {
  readonly name: string;
  readonly why: string;
  readonly text: string;
  readonly messages: readonly (readonly string[])[];
}

function msh(type: string, version: string, more = ''): string {
  return String.raw`MSH|^~\&|LAB|NORTH|EHR|SOUTH|20260105083000||${type}|MSG00001|P|${version}${more}`;
}

const PID = 'PID|1||100200^^^NORTH^MR~900800^^^STATE^SS||TESTER^ANNA^Q^^MS||19800214|F|||1 MAIN ST^^SPRINGFIELD^IL^62701||(555)555-0100';
const PV1 = 'PV1|1|I|3W^301^A^NORTH||||1234^WELBY^MARCUS^^^DR|||MED||||||||V0001';

const TYPES: readonly CorpusMessage[] = [
  { name: 'ADT^A01 2.1', why: 'the oldest version: no trigger event structure, few components', segments: [String.raw`MSH|^~\&|ADT|NORTH|LAB|SOUTH|8901051530||ADT|MSG00001|P|2.1`, 'EVN|A01|8901051530', 'PID|||100200||TESTER^ANNA||19800214|F', 'PV1||I|3W^301'] },
  { name: 'ADT^A04 2.2', why: 'version 2.2', segments: [msh('ADT^A04', '2.2'), 'EVN|A04|19940105', PID, PV1, 'AL1|1|DA|PEN^PENICILLIN|MO|HIVES'] },
  { name: 'ORM^O01 2.3', why: 'version 2.3 and an order group', segments: [msh('ORM^O01', '2.3'), PID, PV1, 'ORC|NW|ORD448^EHR|||SC||1^^^20260105^^R||20260105083000|JDOE', 'OBR|1|ORD448^EHR||24331-1^LIPID PANEL^LN|||20260105080000', 'NTE|1|L|FASTING'] },
  { name: 'ORU^R01 2.3.1', why: 'version 2.3.1 and results that repeat a segment', segments: [msh('ORU^R01', '2.3.1'), PID, 'OBR|1|ORD448^EHR|LAB77^LAB|24331-1^LIPID PANEL^LN|||20260105080000', 'OBX|1|NM|2093-3^CHOLESTEROL^LN||187|mg/dL|<200|N|||F', 'OBX|2|NM|2571-8^TRIGLYCERIDE^LN||203|mg/dL|<150|H|||F', 'OBX|3|SN|2085-9^HDL^LN||>^60|mg/dL|||||F'] },
  { name: 'SIU^S12 2.4', why: 'version 2.4 and resource segments', segments: [msh('SIU^S12', '2.4'), 'SCH|A100^EHR|||||CHECKUP|||30|MIN|^^30^202601121000^202601121030', PID, 'RGS|1|A', 'AIS|1|A|99213^OFFICE VISIT', 'AIP|1|A|1234^WELBY^MARCUS|MD', 'AIL|1|A|CLINIC^2'] },
  { name: 'MDM^T02 2.5', why: 'version 2.5, a document in many OBX segments', segments: [msh('MDM^T02^MDM_T02', '2.5'), 'EVN|T02|20260105', PID, PV1, 'TXA|1|DS|TX|20260105||||||||DOC1||||||AU', 'OBX|1|TX|11488-4^NOTE^LN||The patient is well.', 'OBX|2|TX|11488-4^NOTE^LN||', 'OBX|3|TX|11488-4^NOTE^LN||  Signed.  '] },
  { name: 'DFT^P03 2.5.1', why: 'version 2.5.1 and a charge', segments: [msh('DFT^P03^DFT_P03', '2.5.1'), 'EVN|P03|20260105', PID, PV1, 'FT1|1|||20260105|20260105|CG|99213^OFFICE VISIT^CPT4|||1|125.00^USD'] },
  { name: 'VXU^V04 2.5.1', why: 'a vaccination, with a conformance profile in MSH-21', segments: [msh('VXU^V04^VXU_V04', '2.5.1', '|||ER|AL|||||Z22^CDCPHINVS'), PID, 'ORC|RE||65930^DCS', 'RXA|0|1|20260105||08^HEP B^CVX|0.5|mL^mL^UCUM||00^NEW^NIP001|7832^NURSE^ANN|||||T1234||MSD^MERCK^MVX|||CP|A', 'RXR|C28161^IM^NCIT|RA^RIGHT ARM^HL70163'] },
  { name: 'RDE^O11 2.6', why: 'version 2.6 and a pharmacy order', segments: [msh('RDE^O11^RDE_O11', '2.6'), PID, 'ORC|NW|RX1', 'RXE|1^Q8H&0600,1400,2200^^20260105|00093-0058-01^AMOXICILLIN 500MG CAP^NDC|1||CAP^CAPSULE|||||30|CAP', 'RXR|PO'] },
  { name: 'ADT^A08 2.7', why: 'version 2.7, with the truncation character in MSH-2', segments: [String.raw`MSH|^~\&#|ADT|NORTH|LAB|SOUTH|20260105||ADT^A08^ADT_A01|MSG00001|P|2.7`, 'EVN||20260105', 'PID|1||100200^^^NORTH^MR||TESTER-WITH-A-LONG-NA#^ANNA', PV1] },
  { name: 'ORU^R01 2.8', why: 'version 2.8 and a participation segment', segments: [msh('ORU^R01^ORU_R01', '2.8'), PID, 'OBR|1||LAB77|600-7^BLOOD CULTURE^LN', 'PRT|1|AD||RT^RESULT TO', 'OBX|1|CWE|600-7^BLOOD CULTURE^LN|1.1|112283007^E. COLI^SCT||||||F'] },
  { name: 'ADT^A40 2.5', why: 'a merge, whose old id must not change', segments: [msh('ADT^A40^ADT_A39', '2.5'), 'EVN|A40|20260105', PID, 'MRG|100199^^^NORTH^MR~100198^^^NORTH^MR'] },
  { name: 'ACK 2.5', why: 'an answer, with segments after MSH that name no patient', segments: [msh('ACK^A01^ACK', '2.5'), 'MSA|AE|MSG00001|UNKNOWN KEY', 'ERR||PID^1^3|204^UNKNOWN KEY^HL70357|E'] },
  { name: 'QBP^Q22 2.5', why: 'a query whose parameters hold a repetition of components', segments: [msh('QBP^Q22^QBP_Q21', '2.5'), 'QPD|Q22^FIND^HL7|Q1|@PID.5.1^TESTER~@PID.7^19800214', 'RCP|I|10^RD'] },
];

const PARTS: readonly CorpusMessage[] = [
  { name: 'Z segments', why: 'segments of the sender\'s own, between and after the standard ones', segments: [msh('ADT^A01', '2.5'), 'ZPI|1|LOCAL^VALUE&SUB~TWO', PID, 'Z99|||X', 'ZZZ'] },
  { name: 'segments of no standard', why: 'names that no HL7 table lists, which are not Z segments either', segments: [msh('ADT^A01', '2.5'), 'QQQ|1|A', 'X12|2|B', PID] },
  { name: 'trailing empty fields', why: 'empty parts at the end of a segment, field, repetition and component (#415)', segments: [msh('ADT^A01', '2.5', '|||||'), 'PID|1||100200^^^^~~|||||||||', 'PV1|^^^|~~|&&|^&~^&|', 'NTE|', 'OBX|1|NM|&&^^||~~|'] },
  { name: 'empty first parts', why: 'empty parts before the value', segments: [msh('ADT^A01', '2.5'), 'PID|||~^^^NORTH~^&X||^ANNA|&&MIDDLE'] },
  { name: 'segments without fields', why: 'a name alone, and a name with one separator', segments: [msh('ADT^A01', '2.5'), 'EVN', 'PID|', 'PV1'] },
  { name: 'MSH alone', why: 'the shortest message', segments: [String.raw`MSH|^~\&`] },
  { name: 'explicit nulls', why: '`""` says to delete, an empty field says nothing, at every level (D-658)', segments: [msh('ADT^A08', '2.5'), 'PID|1||100200||TESTER^""^""||""|""|||""^^""', 'PV1|""|I', 'NK1|1|""~""|A&""&B^""&|"" |"|""""'] },
  { name: 'spaces', why: 'padding is content, and so is a field of spaces', segments: [msh('ADT^A01', '2.5'), 'PID| 1 |   |  100200  ^ ^ NORTH |\t|TESTER ^ ANNA', 'NTE|1||   indented', 'NTE|2||ends   '] },
  { name: 'numbers as text', why: 'leading zeros, trailing zeros and signs', segments: [msh('ORU^R01', '2.5'), 'PID|1||000123', 'OBX|1|NM|X||1.50|||||F', 'OBX|2|NM|X||+0.0', 'OBX|3|NM|X||1e5'] },
  { name: 'names of object members', why: 'values that are names of members of every JavaScript object', segments: [msh('ADT^A01', '2.5'), 'PID|__proto__|constructor^prototype|toString', 'ZZZ|hasOwnProperty&valueOf'] },
];

const DELIMITERS: readonly CorpusMessage[] = [
  { name: 'three characters in MSH-2', why: 'no subcomponent separator, so `&` is text (D-292)', segments: [String.raw`MSH|^~\|OLD|NORTH|||19900105||ADT^A01|1|P|2.1`, 'PID|1||A&B^C~D&E||TESTER^ANNA'] },
  { name: 'a header without the escape character', why: 'subcomponents that `&` divides, though the header does not say so', known: 'D-617: read, and written once a script changes the message, with the escape character', segments: ['MSH|^~&|OLD|NORTH|||19900105||ADT^A01|1|P|2.3', 'PID|1||123^^^HOSP&1.2.3&ISO|A&T&B', 'MSH|^~&|SECOND'], readAs: [String.raw`MSH|^~\&|OLD|NORTH|||19900105||ADT^A01|1|P|2.3`, 'PID|1||123^^^HOSP&1.2.3&ISO|A&T&B', String.raw`MSH|^~\&|SECOND`] },
  { name: 'other delimiters', why: 'every delimiter another one, so the usual ones are text', segments: ['MSH$%~*@$LAB$NORTH$$$20260105$$ORU%R01$1$P$2.3', 'PID$1$$100200%%%NORTH@1.2~900$$TESTER%ANNA', 'OBX$1$TX$X$$a|b^c&d\\e *F* f'] },
  { name: 'delimiters that are special in a regular expression', why: '`.`, `*`, `+` and `?` as separators', segments: ['MSH*.+?(*LAB*NORTH***20260105**ORU.R01*1*P*2.3', 'PID*1**100200...NORTH(X+900**TESTER.ANNA'] },
  { name: 'a letter as a delimiter', why: 'a separator that also stands in the names of segments', segments: ['MSH|^~X&|LAB|NORTH|||20260105||ORU^R01|1|P|2.3', 'OBX|1|TX|Y||aXFXb'] },
];

const ESCAPES: readonly CorpusMessage[] = [
  { name: 'every escape', why: 'each sequence of the standard, as it is written', known: String.raw`D-658: getText reads \.br\ as a line feed, and setText writes \X0A\ for one`, segments: [msh('ORU^R01', '2.5'), String.raw`OBX|1|FT|X||\F\\S\\T\\R\\E\ \X0D0A\ \H\bold\N\ \.br\ \.sp 3\\.in+2\\.ti-1\\.ce\ \C2842\ \M2442\ \P\ `] },
  { name: 'line breaks of every kind', why: 'the ways that senders write a line break in a report (#191)', known: String.raw`D-658: getText reads the first three as line breaks, and keeps \.br without its end and RTF`, segments: [msh('ORU^R01', '2.5'), String.raw`OBX|1|FT|X||a\.br\b`, String.raw`OBX|2|TX|X||a\X0A\b\X0D\c\X0D\\X0A\d\X0D0A\e`, String.raw`OBX|3|TX|X||a\\.br\\b\\X0A\\c`, String.raw`OBX|4|TX|X||a\.br b`, String.raw`OBX|5|TX|X||{\rtf1 a\par b}`] },
  { name: 'hex escapes', why: 'bytes of several charsets, which no change may decode', known: '#194: getText reads them by MSH-18 (D-392), and the message keeps them as written', segments: [msh('ORU^R01', '2.5', '|||||8859/1'), String.raw`OBX|1|TX|X||caf\XE9\ \X93\q\X94\ \XC3A9\ \X2019\ \X000D\ \xe9\ `] },
  { name: 'broken escapes', why: 'an escape that never ends, one that is empty and one that no table names', segments: [msh('ORU^R01', '2.5'), String.raw`OBX|1|TX|X||C:\TEMP\FILE`, String.raw`OBX|2|TX|X||a \ b`, String.raw`OBX|3|TX|X||\\`, String.raw`OBX|4|TX|X||\Zlocal\ \XZZ\ ends with \ `.trimEnd()] },
];

const ENDINGS: readonly CorpusMessage[] = [
  { name: 'line feeds', why: 'a message from a file', ending: LF, segments: [msh('ADT^A01', '2.5'), PID, PV1, 'ZZZ|1'] },
  { name: 'line feeds, one at the end', why: 'a file that ends as a text file does', ending: LF, after: LF, segments: [msh('ADT^A01', '2.5'), PID, 'PV1'] },
  { name: 'Windows line ends', why: 'a file from Windows', ending: CRLF, after: CRLF, segments: [msh('ADT^A01', '2.5'), PID, PV1] },
  { name: 'a carriage return at the end', why: 'as the standard has it: every segment ends with one', after: CR, segments: [msh('ADT^A01', '2.5'), PID, PV1] },
  { name: 'line ends of three kinds', why: 'a file that several programs wrote', segments: [msh('ADT^A01', '2.5'), 'EVN|A01', `${PID}\n${PV1}\r\nZZZ|1`], readAs: [msh('ADT^A01', '2.5'), 'EVN|A01', PID, PV1, 'ZZZ|1'] },
  { name: 'blank lines', why: 'lines between the segments, before and after them', ending: '\r\n\r\n', before: '\r\n\n', after: '\r\n\r\n', segments: [msh('ADT^A01', '2.5'), PID, PV1] },
  { name: 'a line of spaces', why: 'blank, but not empty', known: 'DATA-HL7-02: a blank line is no segment, so it is left out when a script changes the message', segments: [msh('ADT^A01', '2.5'), PID, '   ', PV1], readAs: [msh('ADT^A01', '2.5'), PID, PV1] },
  { name: 'two carriage returns and a line feed', why: 'a file that Windows converted twice', ending: '\r\r\n', segments: [msh('ADT^A01', '2.5'), PID, PV1] },
  { name: 'a byte order mark', why: 'a file from Notepad', before: String.fromCharCode(0xfeff), ending: CRLF, segments: [msh('ADT^A01', '2.5', '|||||UNICODE UTF-8'), PID] },
];

const CHARSETS: readonly CorpusMessage[] = [
  { name: 'UTF-8 with MSH-18', why: 'text of two, three and four bytes, one of them a surrogate pair', segments: [msh('ADT^A01', '2.5', '|||||UNICODE UTF-8'), 'PID|1||100200||MÜLLER^ZOË^Ł', 'NTE|1||患者は元気です 😀 €'] },
  { name: 'UTF-8 without MSH-18', why: 'as most senders do it', segments: [msh('ADT^A01', '2.5'), 'PID|1||100200||MÜLLER^ZOË'] },
  { name: 'UTF-8 with a letter in two parts', why: 'a combining accent, which no step may join to its letter', segments: [msh('ADT^A01', '2.5'), `PID|1||100200||ZOE${String.fromCharCode(0x308)}^NOE${String.fromCharCode(0x301)}`] },
  { name: 'Latin-1 with MSH-18', why: 'one byte for each letter', charset: 'latin1', segments: [msh('ADT^A01', '2.5', '|||||8859/1'), 'PID|1||100200||MÜLLER^ZOË^ß', 'NTE|1||37 °C ± 0,5 µg'] },
  { name: 'Latin-1 without MSH-18', why: 'the bytes are no UTF-8, and nothing in the message says so', charset: 'latin1', segments: [msh('ADT^A01', '2.3'), 'PID|1||100200||MÜLLER^ZOË'] },
  { name: 'Windows-1252 that says 8859/1', why: 'typographic quotes and the euro sign, which Latin-1 has not', charset: 'windows-1252', segments: [msh('ORU^R01', '2.5', '|||||8859/1'), 'NTE|1||“stable” – patient’s cost 5 €', PID] },
  { name: 'control characters', why: 'characters that a program for text may treat as the end of a line', segments: [msh('ORU^R01', '2.5'), `NTE|1||a\tb\u0000c\fd${String.fromCharCode(0x0b, 0x85, 0x2028, 0x2029, 0xa0)}e`, PID], known: 'none of them ends a segment (DATA-HL7-02)' },
];

const SIZES: readonly CorpusMessage[] = [
  { name: 'an embedded PDF', why: 'one value of a megabyte', segments: [msh('MDM^T02', '2.5'), PID, `OBX|1|ED|PDF^REPORT||LAB^application^pdf^Base64^${'JVBERi0xLjQK'.repeat(87_500)}||||||F`, 'NTE|1||after it'] },
  { name: 'three thousand segments', why: 'a long result', segments: [msh('ORU^R01', '2.5'), PID, ...Array.from({ length: 3_000 }, (_, i) => `OBX|${String(i + 1)}|NM|${String(i)}^TEST||${String(i * 7)}|mg|||||F`)] },
  { name: 'a field of many repetitions', why: 'more values than a function call takes arguments', known: '#705: a script cannot write the part of a field with a number above 65,536', segments: [msh('ORU^R01', '2.5'), `OBX|1|NA|WAVE||${Array.from({ length: 150_000 }, (_, i) => String(i % 97)).join('~')}|mV`] },
];

const MALFORMED: readonly CorpusMessage[] = [
  { name: 'a line feed in a text', why: 'a sender that does not escape it', known: 'D-224: `set` writes a line break in a value as an escape', segments: [msh('ORU^R01', '2.5'), 'OBX|1|TX|X||line one\nline two\n  line three', 'OBX|2|TX|X||next'] },
  { name: 'a line feed in a text that is ended by line feeds', why: 'only the start of the next line tells the two apart (#187)', ending: LF, segments: [msh('ORU^R01', '2.5'), 'OBX|1|TX|X||line one\nline two', 'NTE|1||next'], known: 'D-224: `set` writes a line break in a value as an escape' },
  { name: 'a segment name in small letters', why: 'no path can name it', known: 'D-691: nothing records it', segments: [msh('ADT^A01', '2.5'), 'pid|1||100200', PV1] },
  { name: 'a segment name in small letters after a line feed', why: 'it does not start as a segment, so it is text of the field before it', known: 'D-691: nothing records it', ending: LF, segments: [msh('ADT^A01', '2.5'), 'EVN|A01', 'pid|1||100200', PV1], readAs: [msh('ADT^A01', '2.5'), 'EVN|A01\npid|1||100200', PV1] },
  { name: 'names that are too short, too long or start with a space', why: 'no path can name them', known: 'D-691: nothing records them', segments: [msh('ADT^A01', '2.5'), 'Z1|1', 'ZLONG|1^2', ' PID|1', '|1|2', '1AB|x', PID] },
  { name: 'text that is no segment', why: 'a line that a person or a program put in', known: 'D-691: nothing records it', segments: [msh('ADT^A01', '2.5'), 'see attachment', PID, '--- end of message ---'] },
  { name: 'a second header', why: 'two messages that lost what stood between them', segments: [msh('ADT^A01', '2.5'), PID, msh('ADT^A08', '2.5'), 'PID|1||200300'] },
  { name: 'a second header with other delimiters', why: 'its first separator is not that of the message (#344)', segments: [msh('ADT^A01', '2.5'), PID, 'MSH#^~\\&#LAB#NORTH###20260105##ADT^A08#2#P#2.5', 'PID#1##200300'] },
  { name: 'a second header with a line feed in its delimiters', why: 'no path writes MSH-2, so the line feed stays', known: 'D-224: `set` writes a line break in a value as an escape', segments: [msh('ADT^A01', '2.5'), 'MSH|^~\n&|LAB\n2', PID] },
  { name: 'names that start as the header does', why: 'they are no header (#344)', segments: [msh('ADT^A01', '2.5'), 'MSHX|1|2', 'MSH', PID] },
  { name: 'an end-of-block byte', why: 'a frame that was cut at the wrong place', known: 'D-691: nothing records it', segments: [msh('ADT^A01', '2.5'), PID, String.fromCharCode(0x1c)] },
  { name: 'delimiters in a text', why: 'a sender that does not escape `&` and `^`', segments: [msh('ORU^R01', '2.5'), 'OBX|1|TX|X||Smith & Sons ^ Co ~ 5', 'OBR|1|||A&B & C'] },
  { name: 'a field too many', why: 'more fields than the standard has', segments: [msh('ADT^A01', '2.5'), `EVN${'|x'.repeat(300)}`, PID] },
];

export const CORPUS: readonly CorpusMessage[] = [...TYPES, ...PARTS, ...DELIMITERS, ...ESCAPES, ...ENDINGS, ...CHARSETS, ...SIZES, ...MALFORMED];

const FIRST = [msh('ADT^A01', '2.5'), 'PID|1||100200||', 'PV1|1|I|'];
const SECOND = [msh('ORU^R01', '2.5'), 'OBX|1|TX|X||line one\nline two', 'ZZZ|'];

export const BATCHES: readonly CorpusBatch[] = [
  { name: 'a file with every envelope', why: 'FHS and BHS around the messages', messages: [FIRST, SECOND], text: [String.raw`FHS|^~\&|LAB`, String.raw`BHS|^~\&|LAB`, ...FIRST, ...SECOND, 'BTS|2', 'FTS|1', ''].join(CR) },
  { name: 'a file without an envelope', why: 'only the headers tell the messages apart', messages: [FIRST, SECOND, FIRST], text: [...FIRST, ...SECOND, ...FIRST].join(CR) },
  { name: 'a file with line feeds', why: 'a line feed in a text beside those that end a segment', messages: [FIRST, SECOND], text: [String.raw`BHS|^~\&|LAB`, ...FIRST, ...SECOND, 'BTS|2', ''].join(LF) },
  { name: 'a file with other delimiters', why: 'the envelope names the separator, which says where a line feed ends a segment', messages: [['MSH$%~*@$LAB', 'PID$1$$A|B']], text: ['BHS$%~*@$LAB', 'MSH$%~*@$LAB', 'PID$1$$A|B', 'BTS$1'].join(LF) },
];

export function textOf({ segments, ending = CR, before = '', after = '' }: CorpusMessage): string {
  return before + segments.join(ending) + after;
}

/** What Windows-1252 has where Latin-1 has control characters, as far as the corpus uses it. */
const WINDOWS_1252: Readonly<Record<string, number>> = { '€': 0x80, '’': 0x92, '“': 0x93, '”': 0x94, '–': 0x96 };

/** The bytes as the sender writes them. */
export function bytesOf(message: CorpusMessage): Buffer {
  const text = textOf(message);
  if (message.charset === undefined) return Buffer.from(text, 'utf8');
  return Buffer.from(Array.from(text, (character) => WINDOWS_1252[character] ?? character.charCodeAt(0)));
}
