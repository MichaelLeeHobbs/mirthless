// The names of exported files (D-622). They are for people: an import never reads anything out of one.

const MAX_NAME = 50;

const ID_START = 8;

/** Windows opens a device for these, with any extension. */
const RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/;

/** Lower-case ASCII; empty for a name that has none. */
export function plainName(name: string | null): string {
  const plain = (name ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  const words = plain.split(/[^a-z0-9]+/).filter((word) => word !== '');
  const text = words.join('-').slice(0, MAX_NAME);
  return text.endsWith('-') ? text.slice(0, -1) : text;
}

/** The start of the id keeps two with one name apart, whatever else is in the export. */
export function folderNameOf(name: string, id: string, fallback: string): string {
  return `${plainName(name) || fallback}-${id.slice(0, ID_START)}`;
}

interface Named {
  readonly name: string | null;
  readonly key: string;
}

/** Each item's own name, or with its key when it has none or shares it, so that no name depends on the order. */
export function fileNamesOf(items: readonly Named[], fallback: string): readonly string[] {
  const plain = items.map((item) => plainName(item.name));
  const uses = new Map<string, number>();
  for (const name of plain) uses.set(name, (uses.get(name) ?? 0) + 1);
  return items.map((item, i) => {
    const name = plain[i] ?? '';
    const alone = name !== '' && uses.get(name) === 1 && !RESERVED.test(name);
    return alone ? name : `${name || fallback}-${item.key.slice(0, ID_START)}`;
  });
}
