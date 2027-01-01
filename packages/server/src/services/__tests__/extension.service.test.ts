import { describe, it, expect } from 'vitest';
import {
  CONNECTOR_TYPES, DATA_TYPE, DESTINATION_CONNECTOR_TYPES, EXTENSION_TYPE, SOURCE_CONNECTOR_TYPES, extensionResponseSchema,
} from '@galvanigraph/core-models';
import { ExtensionService } from '../extension.service.js';
import extensionRoutes from '../../routes/extension.routes.js';

const connectors = ExtensionService.list().filter((e) => e.type === EXTENSION_TYPE.CONNECTOR);
const dataTypes = ExtensionService.list().filter((e) => e.type === EXTENSION_TYPE.DATA_TYPE);
const connectorId = (type: string): string => type.toLowerCase().replace('_', '-');

describe('the extension catalog', () => {
  it('has every connector type once, and no other', () => {
    expect(connectors.map((e) => e.id).sort()).toEqual(CONNECTOR_TYPES.map(connectorId).sort());
  });

  it.each(CONNECTOR_TYPES)('says in which directions %s works', (type) => {
    const sources: readonly string[] = SOURCE_CONNECTOR_TYPES;
    const destinations: readonly string[] = DESTINATION_CONNECTOR_TYPES;
    const entry = connectors.find((e) => e.id === connectorId(type));
    expect(entry?.capabilities.includes('source')).toBe(sources.includes(type));
    expect(entry?.capabilities.includes('destination')).toBe(destinations.includes(type));
  });

  it('has every data type once, and no other', () => {
    expect(dataTypes.map((e) => e.id).sort()).toEqual(Object.values(DATA_TYPE).map((t) => `dt-${t.toLowerCase()}`).sort());
  });

  it('sends what the response schema names and nothing else, so no switch that does nothing (#953)', () => {
    const strict = extensionResponseSchema.strict();
    for (const entry of ExtensionService.list()) expect(strict.parse(entry)).toEqual(entry);
    expect(Object.keys(extensionResponseSchema.shape)).not.toContain('enabled');
  });
});

describe('ExtensionService.getById', () => {
  it('returns the entry of a connector', () => {
    expect(ExtensionService.getById('tcp-mllp')).toMatchObject({
      ok: true, value: { id: 'tcp-mllp', name: 'TCP/MLLP', type: 'CONNECTOR', capabilities: ['source', 'destination'] },
    });
  });

  it('returns the entry of a data type', () => {
    expect(ExtensionService.getById('dt-hl7v2')).toMatchObject({
      ok: true, value: { id: 'dt-hl7v2', type: 'DATA_TYPE', capabilities: ['inbound', 'outbound'] },
    });
  });

  it('returns NOT_FOUND for an unknown id', () => {
    expect(ExtensionService.getById('nonexistent')).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

it('offers only reads of the catalog (#953)', () => {
  const layers = extensionRoutes.stack as unknown as ReadonlyArray<{ readonly route: { readonly path: string; readonly methods: object } }>;
  expect(layers.map(({ route }) => [route.path, Object.keys(route.methods)])).toEqual([['/', ['get']], ['/:id', ['get']]]);
});
