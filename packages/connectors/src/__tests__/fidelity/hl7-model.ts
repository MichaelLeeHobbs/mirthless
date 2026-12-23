// What a message must be after a change, worked out without the parser that the tests check: a
// segment is its text split at the separators, and nothing else.

export interface Delimiters {
  readonly field: string;
  readonly repetition: string;
  readonly component: string;
  /** Null when MSH-2 names none. */
  readonly subComponent: string | null;
}

/** One value of a message. Its number in the segment counts from 1, as in a path. */
export interface Place {
  readonly path: string;
  readonly text: string;
  readonly segment: number;
  readonly at: readonly number[];
}

export function delimitersOf(header: string): Delimiters {
  const [, component, repetition, , subComponent] = [header[3], ...header.slice(4)];
  const field = header[3]!;
  return { field, component: component!, repetition: repetition!, subComponent: subComponent === undefined || subComponent === field ? null : subComponent };
}

/** Without a subcomponent separator a component is its own and only subcomponent. */
function withOnlySubComponents(places: readonly Omit<Place, 'segment'>[]): Omit<Place, 'segment'>[] {
  return places.flatMap((place) => (place.at.length === 3 ? [place, { ...place, path: `${place.path}.1` }] : [place]));
}

function separators({ field, repetition, component, subComponent }: Delimiters): readonly string[] {
  return [field, repetition, component, ...(subComponent === null ? [] : [subComponent])];
}

function nameOf(segment: string, field: string): string {
  return segment.split(field, 1)[0]!;
}

function placesIn(text: string, path: string, at: readonly number[], levels: readonly string[], places: Omit<Place, 'segment'>[]): void {
  const open = [{ text, path, at }];
  while (open.length > 0) {
    const value = open.pop()!;
    places.push(value);
    const separator = levels[value.at.length];
    if (separator === undefined) continue;
    const isRepetition = value.at.length === 1;
    value.text.split(separator).forEach((part, i) => {
      open.push({ text: part, path: isRepetition ? `${value.path}[${String(i + 1)}]` : `${value.path}.${String(i + 1)}`, at: [...value.at, i] });
    });
  }
}

/** Every field, repetition, component and subcomponent that a path can name, but for the delimiters in MSH-1 and MSH-2. */
export function placesOf(segments: readonly string[]): Place[] {
  const delimiters = delimitersOf(segments[0]!);
  const seen = new Map<string, number>();
  return segments.flatMap((segment, index) => {
    const name = nameOf(segment, delimiters.field);
    const nth = (seen.get(name) ?? 0) + 1;
    seen.set(name, nth);
    if (!/^[A-Z][A-Z0-9]{2}$/.test(name)) return [];
    const places: Omit<Place, 'segment'>[] = [];
    segment.split(delimiters.field).forEach((text, i) => {
      if (i === 0 || (name === 'MSH' && i === 1)) return;
      placesIn(text, `${name}[${String(nth)}].${String(name === 'MSH' ? i + 1 : i)}`, [i], separators(delimiters), places);
    });
    const all = delimiters.subComponent === null ? withOnlySubComponents(places) : places;
    return all.map((place) => ({ ...place, segment: index }));
  });
}

function withPart(text: string, at: readonly number[], levels: readonly string[], value: string): string {
  const outer: { readonly parts: string[]; readonly index: number }[] = [];
  let rest = text;
  at.forEach((index, level) => {
    const parts = rest.split(levels[level]!);
    outer.push({ parts, index });
    rest = parts[index]!;
  });
  return outer.reduceRight((inner, { parts, index }, level) => parts.map((part, i) => (i === index ? inner : part)).join(levels[level]!), value);
}

/** The segments with one value replaced. */
export function edited(segments: readonly string[], place: Place, value: string): string[] {
  const levels = separators(delimitersOf(segments[0]!));
  return segments.map((segment, i) => (i === place.segment ? withPart(segment, place.at, levels, value) : segment));
}
