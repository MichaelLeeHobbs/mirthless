interface MetadataColumn {
  readonly name: string;
  readonly mappingExpression: string | null;
}

/** For each column what is wrong with its name, or null. The server refuses an empty name and a repeated one. */
export function columnNameProblems(columns: readonly MetadataColumn[]): ReadonlyArray<string | null> {
  const names = columns.map((c) => c.name);
  return names.map((name, i) => {
    if (name.trim() === '') return 'Give the column a name.';
    return names.indexOf(name) === i ? null : 'Another column has this name.';
  });
}

/** Why the column stays empty, or null. */
export function mappingHint(mapping: string | null): string | null {
  const name = (mapping ?? '').trim();
  if (name === '') return 'Without a variable the column stays empty.';
  const inner = /^\$\{(.*)\}$/.exec(name)?.[1];
  return inner === undefined ? null : `Write the name alone: ${inner}`;
}
