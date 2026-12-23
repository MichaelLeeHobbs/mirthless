#!/usr/bin/env node
// Writes packages/web/src/lib/hl7-names.ts, the field names the message viewer shows (D-578).
// Usage: node scripts/hl7-names.mjs <checkout of https://github.com/HL7/v2-to-fhir at SOURCE_COMMIT>

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const SOURCE_COMMIT = '873b331b3890c8bc5d62ef9b4dabb41801aac70d';
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../packages/web/src/lib/hl7-names.ts');

/** The first three cells of each line: sort order, identifier (`PID-5`, `XPN.1`), name, and the fourth, its data type. */
function readCells(file) {
  const cell = /("(?:[^"]|"")*"|[^,\r\n]*)(,|\r?\n|$)/gy;
  const rows = [[]];
  for (const [whole, text, end] of readFileSync(file, 'utf8').matchAll(cell)) {
    if (whole === '') break;
    rows.at(-1).push(text.startsWith('"') ? text.slice(1, -1).replaceAll('""', '"') : text);
    if (end !== ',') rows.push([]);
  }
  return rows;
}

const clean = (text = '') => text.replace(/[\u2013\u2014]/g, '-').replace(/\s+/g, ' ').trim();

/** `Set ID - PID` in the PID segment is `Set ID`. */
function readable(name, table) {
  const short = clean(name).replace(/ [*+]$/, '').replace(new RegExp(`\\s*-\\s*${table}$`), '');
  return short.charAt(0).toUpperCase() + short.slice(1);
}

/** The guide names the second value of NR (numeric range) `Num1`, which is SN's. */
const WRONG_IN_GUIDE = new Set(['NR']);

function readTables(folder) {
  const tables = new Map();
  for (const file of readdirSync(folder).filter((f) => f.endsWith('.csv')).sort()) {
    for (const [, identifier, name, type] of readCells(path.join(folder, file))) {
      const id = /^([A-Z][A-Z0-9]{1,2})[-.](\d+)$/.exec(clean(identifier));
      if (id === null || clean(name) === '') continue;
      const names = tables.get(id[1]) ?? [];
      const found = names[Number(id[2]) - 1];
      if (!found?.type) names[Number(id[2]) - 1] = { name: found?.name ?? readable(name, id[1]), type: /^[A-Z]{2,3}/.exec(clean(type))?.[0] ?? '' };
      tables.set(id[1], names);
    }
  }
  return tables;
}

const mappings = path.join(process.argv[2] ?? '.', 'mappings');
const segments = readTables(path.join(mappings, 'segments'));
// A type of one component has no names of its own to show.
const types = new Map([...readTables(path.join(mappings, 'datatypes'))].filter(([type, names]) => names.length > 1 && !WRONG_IN_GUIDE.has(type)));

function print(constant, tables) {
  const lines = [...tables].filter(([, names]) => names[0] !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, names]) => {
    const texts = Array.from(names, (n) => (n === undefined ? '' : types.has(n.type) ? `${n.name}|${n.type}` : n.name));
    return `  ${key}: [${texts.map((t) => `'${t.replaceAll("'", "\\'")}'`).join(', ')}],`;
  });
  return `export const ${constant}: Readonly<Record<string, readonly string[]>> = {\n${lines.join('\n')}\n};\n`;
}

writeFileSync(OUT, `// Written by scripts/hl7-names.mjs; do not edit. Names from the HL7 Version 2 to FHIR implementation
// guide of HL7 International, https://github.com/HL7/v2-to-fhir at ${SOURCE_COMMIT},
// which it publishes under CC0-1.0 (\`license\` in its sushi-config.yaml). See D-578.

/** Each field's name in order, and after \`|\` its data type when that has components. Empty where the guide has none. */
${print('HL7_FIELDS', segments)}
/** The same for the components of a data type. */
${print('HL7_COMPONENTS', types)}`);
