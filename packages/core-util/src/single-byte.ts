/**
 * Windows-1252 characters for bytes 0x80 to 0x9F. The five bytes it leaves
 * undefined (0x81, 0x8D, 0x8F, 0x90, 0x9D) keep their C1 code points, as the
 * WHATWG Encoding Standard decodes them.
 */
const CHARS_80_9F: readonly number[] = [
  0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F,
  0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178,
];

const WINDOWS_1252 = Uint16Array.from({ length: 256 }, (_, byte) => CHARS_80_9F[byte - 0x80] ?? byte);

/**
 * The other single-byte charsets that `TextDecoder` reads one way in Node 24.0 to 24.13 and another in later
 * ones (D-484): the code points of bytes 0x80 to 0xFF, from the index files of the WHATWG Encoding Standard.
 * FFFD is a byte the charset does not define.
 */
const CODE_POINTS_80_FF: Readonly<Record<string, readonly string[]>> = {
  'ibm866': [
    '0410041104120413041404150416041704180419041a041b041c041d041e041f0420042104220423042404250426042704280429042a042b042c042d042e042f',
    '0430043104320433043404350436043704380439043a043b043c043d043e043f259125922593250225242561256225562555256325512557255d255c255b2510',
    '25142534252c251c2500253c255e255f255a25542569256625602550256c25672568256425652559255825522553256b256a2518250c25882584258c25902580',
    '0440044104420443044404450446044704480449044a044b044c044d044e044f040104510404045404070457040e045e00b0221900b7221a211600a425a000a0',
  ],
  'koi8-u': [
    '25002502250c251025142518251c2524252c2534253c258025842588258c2590259125922593232025a02219221a22482264226500a0232100b000b200b700f7',
    '25502551255204510454255404560457255725582559255a255b0491045e255e255f25602561040104042563040604072566256725682569256a0490040e00a9',
    '044e0430043104460434043504440433044504380439043a043b043c043d043e043f044f044004410442044304360432044c044b04370448044d04490447044a',
    '042e0410041104260414041504240413042504180419041a041b041c041d041e041f042f042004210422042304160412042c042b04170428042d04290427042a',
  ],
  'windows-874': [
    '20ac008100820083008420260086008700880089008a008b008c008d008e008f009020182019201c201d20222013201400980099009a009b009c009d009e009f',
    '00a00e010e020e030e040e050e060e070e080e090e0a0e0b0e0c0e0d0e0e0e0f0e100e110e120e130e140e150e160e170e180e190e1a0e1b0e1c0e1d0e1e0e1f',
    '0e200e210e220e230e240e250e260e270e280e290e2a0e2b0e2c0e2d0e2e0e2f0e300e310e320e330e340e350e360e370e380e390e3afffdfffdfffdfffd0e3f',
    '0e400e410e420e430e440e450e460e470e480e490e4a0e4b0e4c0e4d0e4e0e4f0e500e510e520e530e540e550e560e570e580e590e5a0e5bfffdfffdfffdfffd',
  ],
  'windows-1253': [
    '20ac0081201a0192201e20262020202100882030008a2039008c008d008e008f009020182019201c201d20222013201400982122009a203a009c009d009e009f',
    '00a00385038600a300a400a500a600a700a800a9fffd00ab00ac00ad00ae201500b000b100b200b3038400b500b600b703880389038a00bb038c00bd038e038f',
    '0390039103920393039403950396039703980399039a039b039c039d039e039f03a003a1fffd03a303a403a503a603a703a803a903aa03ab03ac03ad03ae03af',
    '03b003b103b203b303b403b503b603b703b803b903ba03bb03bc03bd03be03bf03c003c103c203c303c403c503c603c703c803c903ca03cb03cc03cd03cefffd',
  ],
  'windows-1255': [
    '20ac0081201a0192201e20262020202102c62030008a2039008c008d008e008f009020182019201c201d20222013201402dc2122009a203a009c009d009e009f',
    '00a000a100a200a320aa00a500a600a700a800a900d700ab00ac00ad00ae00af00b000b100b200b300b400b500b600b700b800b900f700bb00bc00bd00be00bf',
    '05b005b105b205b305b405b505b605b705b805b905ba05bb05bc05bd05be05bf05c005c105c205c305f005f105f205f305f4fffdfffdfffdfffdfffdfffdfffd',
    '05d005d105d205d305d405d505d605d705d805d905da05db05dc05dd05de05df05e005e105e205e305e405e505e605e705e805e905eafffdfffd200e200ffffd',
  ],
};

const TABLES: ReadonlyMap<string, Uint16Array> = new Map([
  ['windows-1252', WINDOWS_1252] as const,
  ...Object.entries(CODE_POINTS_80_FF).map(([encoding, lines]) => {
    const high = lines.join('');
    return [encoding, Uint16Array.from({ length: 256 }, (_, byte) => (byte < 0x80 ? byte : parseInt(high.slice((byte - 0x80) * 4, (byte - 0x7f) * 4), 16)))] as const;
  }),
]);

const ASCII = Uint16Array.from({ length: 256 }, (_, byte) => (byte < 0x80 ? byte : 0xfffd));

/** A call takes only so many arguments. */
const CHUNK_BYTES = 8192;

function decodeWith(table: Uint16Array, bytes: Uint8Array): string {
  const chunks: string[] = [];
  const chars = new Uint16Array(Math.min(CHUNK_BYTES, bytes.length));
  for (let start = 0; start < bytes.length; start += CHUNK_BYTES) {
    const chunk = bytes.subarray(start, start + CHUNK_BYTES);
    // A callback per byte, or spreading a typed array, blocks the server for seconds on a large body.
    for (let i = 0; i < chunk.length; i++) chars[i] = table[chunk[i]!]!;
    const text: string = Reflect.apply(String.fromCharCode, null, chars.subarray(0, chunk.length));
    chunks.push(text);
  }
  return chunks.join('');
}

/**
 * Not `new TextDecoder('windows-1252')`: Node 22.20 and 24.13 decode it as
 * Latin-1 without an error, and a Node without full ICU does not have it (D-351).
 */
export function decodeWindows1252(bytes: Uint8Array): string {
  return decodeWith(WINDOWS_1252, bytes);
}

/** A byte above 0x7F becomes U+FFFD. Node's `ascii` reads it as another letter, and `TextDecoder` as Windows-1252. */
export function decodeAscii(bytes: Uint8Array): string {
  return decodeWith(ASCII, bytes);
}

/**
 * How to read a charset that not every Node reads alike, by the name `TextDecoder` gives it; a byte it does
 * not define becomes U+FFFD. Undefined for any other charset.
 */
export function singleByteDecoder(encoding: string): ((bytes: Uint8Array) => string) | undefined {
  const table = TABLES.get(encoding);
  return table && ((bytes): string => decodeWith(table, bytes));
}
