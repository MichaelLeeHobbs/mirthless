// What the preview and the result of a Mirth import say of each channel (#848).

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChannelImportOutcome, MirthChannelReport } from '@galvanigraph/core-models';

vi.mock('../../lib/db.js', () => ({ db: {} }));
vi.mock('../../lib/event-emitter.js', () => ({ emitEvent: vi.fn() }));

import { CHANNEL_READER, convertChannel, transformer } from '../../../test/mirth-channel.js';
import { ChannelImportService } from '../channel-import.service.js';
import { MirthImportService } from '../mirth-import.service.js';

const [A, B, COPY] = ['5c000848-0000-4000-8000-00000000000a', '5c000848-0000-4000-8000-00000000000b', '5c000848-0000-4000-8000-0000000000aa'];

interface Channel {
  readonly id: string;
  readonly name: string;
  /** On a schedule, which holds the channel. */
  readonly time?: boolean;
  readonly enabled?: boolean;
  readonly script?: string;
}

function channelXml({ id, name, time = false, enabled = true, script = '' }: Channel): string {
  const poll = time ? '<pollConnectorProperties version="4.5.0"><pollingType>TIME</pollingType><pollingHour>3</pollingHour></pollConnectorProperties>' : '';
  return `<channel version="4.5.0"><id>${id}</id><name>${name}</name><deployScript>${script}</deployScript>`
    + `<sourceConnector version="4.5.0"><metaDataId>0</metaDataId><name>s</name><properties class="com.mirth.connect.connectors.${CHANNEL_READER.className}" version="4.5.0">${poll}</properties>`
    + `<transformer version="4.5.0">${transformer('RAW')}</transformer><filter version="4.5.0"><elements/></filter><transportName>${CHANNEL_READER.transport}</transportName><enabled>true</enabled></sourceConnector>`
    + `<destinationConnectors/><exportData><metadata><enabled>${String(enabled)}</enabled></metadata></exportData></channel>`;
}

const list = (...channels: readonly Channel[]): string => `<list>${channels.map(channelXml).join('')}</list>`;

function preview(xml: string): { readonly reports: readonly MirthChannelReport[]; readonly general: readonly string[]; readonly warnings: readonly string[] } {
  const result = MirthImportService.convertXml(xml);
  if (!result.ok) throw result.error;
  return result.value;
}

function here(...ids: readonly string[]): void {
  vi.spyOn(ChannelImportService, 'idsHere').mockResolvedValue(new Set(ids));
}

async function dryRun(xml: string, collisionMode: 'SKIP' | 'RENAME'): Promise<readonly MirthChannelReport[]> {
  const result = await MirthImportService.importFromXml(xml, { collisionMode, dryRun: true });
  if (!result.ok) throw result.error;
  return result.value.convertResult.reports;
}

async function imported(xml: string, collisionMode: 'SKIP' | 'RENAME', outcomes: ReadonlyArray<readonly [id: string, outcome: ChannelImportOutcome]>): Promise<readonly MirthChannelReport[]> {
  vi.spyOn(ChannelImportService, 'importChannels').mockImplementation(async (_entries, _mode, _context, placement) => {
    if (placement !== undefined && placement !== 'restore') outcomes.forEach(([id, outcome]) => placement.onOutcome?.(outcome, id));
    return { ok: true, value: { created: 0, updated: 0, skipped: 0, errors: [], notices: [] }, error: null };
  });
  const result = await MirthImportService.importFromXml(xml, { collisionMode, dryRun: false });
  if (!result.ok) throw result.error;
  return result.value.convertResult.reports;
}

afterEach(() => { vi.restoreAllMocks(); });

describe('the preview of a Mirth import', () => {
  it('says for each channel why it stays disabled and what differs, once and without its name', () => {
    const { reports, warnings } = preview(list({ id: A, name: 'Nightly', time: true }, { id: B, name: 'Plain' }));
    expect(reports.map(({ id, name, disabledInMirth, outcome }) => ({ id, name, disabledInMirth, outcome }))).toEqual([
      { id: A, name: 'Nightly', disabledInMirth: false, outcome: null }, { id: B, name: 'Plain', disabledInMirth: false, outcome: null },
    ]);
    const [nightly, plain] = reports;
    expect(nightly?.holds).toEqual([expect.stringContaining('polls on a schedule')]);
    expect(nightly?.warnings.length).toBeGreaterThan(0);
    expect(nightly?.warnings.filter((w) => w.includes('Channel "Nightly"') || w.includes('imported disabled because'))).toEqual([]);
    expect(warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^Channel "Nightly": imported disabled because/)]));
    expect(plain).toMatchObject({ holds: [], warnings: [] });
  });

  it('gives a channel that is disabled in Mirth the reasons too, for when someone enables it', () => {
    expect(preview(list({ id: A, name: 'Off', time: true, enabled: false })).reports[0]).toMatchObject({ disabledInMirth: true, holds: [expect.stringContaining('schedule')] });
  });

  it('says in the description of a channel that is disabled in Mirth what else to decide, and leaves one without a reason alone', () => {
    const result = MirthImportService.convertXml(list({ id: A, name: 'Off', time: true, enabled: false }, { id: B, name: 'Plain', enabled: false }));
    if (!result.ok) throw result.error;
    expect(result.value.channels).toMatchObject([
      { enabled: false, description: expect.stringMatching(/^Disabled in Mirth, and the import would have disabled it too: .*schedule/) },
      { enabled: false, description: null },
    ]);
    expect(result.value.warnings.filter((w) => w.includes('imported disabled because'))).toEqual([]);
  });

  it('lists the scripts that are drafts with what is left to write, and not a second time among what differs', () => {
    const { reports: [drafted, plain], warnings } = preview(list({ id: A, name: 'Drafted', script: "globalMap.put('t', new Packages.a.B());" }, { id: B, name: 'Plain' }));
    expect(drafted?.drafts).toEqual([{ name: 'Channel deploy script', left: 1 }]);
    expect(drafted?.holds).toEqual([expect.stringContaining('drafts made from')]);
    expect(drafted?.warnings).toEqual([]);
    expect(warnings).toEqual(expect.arrayContaining([expect.stringContaining('Channel deploy script (1 piece to write)')]));
    expect(plain).toMatchObject({ drafts: [], holds: [] });
  });

  it('does not repeat a reason of a connector that has several among what differs', () => {
    const { reports: [report] } = convertChannel({ transport: 'HTTP Listener', className: 'http.HttpReceiverProperties', properties: '<sourceConnectorProperties version="4.5.0"><responseVariable>Auto-generate (After source transformer)</responseVariable></sourceConnectorProperties><xmlBody>true</xmlBody><responseStatusCode>$code.trim()</responseStatusCode>' });
    expect(report?.holds).toEqual([expect.stringMatching(/^its HTTP Listener gives the channel an XML document .*; it answers with the status /)]);
    expect(report?.warnings.filter((w) => /XML document|answers with the status/.test(w))).toEqual([]);
    expect(report?.warnings).toEqual(expect.arrayContaining([expect.stringContaining('refuses (415) text that is not UTF-8')]));
  });

  it('says which channels are here already, unless only the file is looked at', async () => {
    const file = list({ id: A, name: 'One' }, { id: B, name: 'Two' });
    here(B);
    expect((await dryRun(file, 'SKIP')).map((r) => r.isHere)).toEqual([false, true]);
    expect(preview(file).reports.map((r) => r.isHere)).toEqual([null, null]);
  });

  it('says of copies what the import will, under the ids of the originals', async () => {
    here(A);
    vi.spyOn(ChannelImportService, 'copyIds').mockResolvedValue(new Map([[A, COPY]]));
    const reports = await dryRun(list({ id: A, name: 'One' }, { id: B, name: 'Two', script: "routeMessage('One', '');" }), 'RENAME');
    expect(reports.map(({ id, isHere, outcome }) => [id, isHere, outcome])).toEqual([[A, true, null], [B, false, null]]);
    expect(reports[1]?.warnings).toEqual([expect.stringMatching(/^its scripts may reach the channel "One" by its name/)]);
  });

  it('keeps apart what belongs to no channel', () => {
    const backup = `<serverConfiguration version="4.5.0"><channels>${channelXml({ id: A, name: 'Plain' })}</channels><users><user><id>1</id><username>jo</username></user></users></serverConfiguration>`;
    const { reports, general } = preview(backup);
    expect(general).toEqual([expect.stringContaining('users')]);
    expect(reports[0]?.warnings).toEqual([]);
  });
});

describe('the files Mirth writes', () => {
  const one = channelXml({ id: A, name: 'One' });

  it.each([
    ['of one channel', one],
    ['of several channels, with one in it', `<list>${one}</list>`],
    ['of a server', `<serverConfiguration version="4.5.0"><channels>${one}</channels></serverConfiguration>`],
    ['of a channel group', `<channelGroup version="4.5.0"><id>g</id><name>Lab</name><channels>${one}</channels></channelGroup>`],
  ])('are read: an export %s', (_what, xml) => {
    expect(preview(xml).reports.map((r) => r.name)).toEqual(['One']);
  });

  it('say that a channel group itself is not imported', () => {
    expect(preview(`<channelGroup version="4.5.0"><id>g</id><name>Lab</name><channels>${one}${one}</channels></channelGroup>`).general).toEqual([expect.stringContaining('The channel group "Lab" is not made here')]);
  });
});

describe('the result of a Mirth import', () => {
  it('says what became of each channel', async () => {
    here(A);
    const reports = await imported(list({ id: A, name: 'One' }, { id: B, name: 'Two' }), 'SKIP', [[A, 'skipped'], [B, 'failed']]);
    expect(reports.map(({ name, outcome }) => [name, outcome])).toEqual([['One', 'skipped'], ['Two', 'failed']]);
  });

  it('has the id of a copy, and what its scripts reach by a name', async () => {
    here(A);
    vi.spyOn(ChannelImportService, 'copyIds').mockResolvedValue(new Map([[A, COPY]]));
    const reports = await imported(list({ id: A, name: 'One' }, { id: B, name: 'Two', script: "routeMessage('One', '');" }), 'RENAME', [[COPY, 'created'], [B, 'created']]);
    expect(reports.map(({ id, outcome }) => [id, outcome])).toEqual([[COPY, 'created'], [B, 'created']]);
    expect(reports[1]?.warnings).toEqual([expect.stringMatching(/^its scripts may reach the channel "One" by its name/)]);
  });
});
