import { buffer } from 'node:stream/consumers';
import { Readable } from 'node:stream';
import { pack, type Header } from 'tar-stream';
import { describe, it, expect } from 'vitest';
import { gitArchive } from '../git-archive.js';
import { readArchive } from '../read-archive.js';

type Item = readonly [name: string, content?: string | Buffer, header?: Partial<Header>];

const CHANNEL: Item = ['channels/adt-1/channel.json', '{}'];

function tarOf(...items: readonly Item[]): Promise<Buffer> {
  const archive = pack();
  const written = buffer(Readable.from(archive));
  for (const [name, content = '', header = {}] of items) archive.entry({ name, ...header }, content);
  archive.finalize();
  return written;
}

const read = (...items: readonly Item[]): Promise<unknown> => tarOf(...items).then((tar) => readArchive(tar, 'channels', 'channel.json'));

describe('reading an archive', () => {
  it('gives the files that an export wrote, by their path under the root', async () => {
    const tar = await gitArchive('channels', [{ path: 'channels/adt-1/channel.json', text: '{}\n' }, { path: 'channels/adt-1/source/script.js', text: '\uFEFFé\r\n' }]);
    expect(await readArchive(tar, 'channels', 'channel.json')).toEqual([
      { path: '.gitattributes', text: '* -text\n' }, { path: 'adt-1/channel.json', text: '{}\n' }, { path: 'adt-1/source/script.js', text: '\uFEFFé\r\n' },
    ]);
  });

  it.each(['', './', 'repo-1a2b3c/', 'deploy/galvani/'])('finds the folder behind the prefix %j, and leaves alone what is beside it', async (prefix) => {
    expect(await read(
      [`${prefix}channels/`, '', { type: 'directory' }], [`${prefix}channels/adt-1/channel.json`, '{}'],
      [`${prefix}README.md`, 'x'], [`${prefix}current`, '', { type: 'symlink', linkname: '/etc/passwd' }], [`${prefix}logo.png`, Buffer.from([0xff, 0xfe])],
    )).toEqual([{ path: 'adt-1/channel.json', text: '{}' }]);
  });

  it.each<[string, Item, string]>([
    ['a path that goes up', ['channels/../../etc/passwd', 'x'], '".."'],
    ['one that goes up beside the folder', ['../x', 'x'], '".."'],
    ['an absolute path', ['/etc/passwd', 'x'], 'absolute'],
    ['a drive', ['C:/x', 'x'], 'absolute'],
    ['a backslash', ['channels\\adt-1\\x.js', 'x'], 'backslash'],
    ['a symbolic link', ['channels/adt-1/x.js', '', { type: 'symlink', linkname: '../../../etc/passwd' }], 'symlink'],
    ['a hard link', ['channels/adt-1/x.js', '', { type: 'link', linkname: 'channels/adt-1/channel.json' }], 'link'],
    ['a device', ['channels/adt-1/x.js', '', { type: 'character-device' }], 'character-device'],
    ['one file twice', ['channels/ADT-1/Channel.json', '{}'], 'twice'],
    ['a file that is too large', ['channels/adt-1/x.js', Buffer.alloc(10 * 1024 * 1024 + 1, 0x20)], 'more than 10485760 bytes'],
    ['a file that is not UTF-8', ['channels/adt-1/x.js', Buffer.from([0x61, 0xe9])], 'not UTF-8'],
    ['a second folder of channels', ['old/channels/adt-1/channel.json', '{}'], 'more than one channels folder'],
  ])('refuses %s, and says which entry', async (_what, item, reason) => {
    await expect(read(CHANNEL, item)).rejects.toThrow(reason);
  });

  it('refuses an archive without a channel, a tar that was cut off, and what is no tar', async () => {
    await expect(read(['README.md', 'x'])).rejects.toThrow('has no channels/<folder>/channel.json');
    const whole = await tarOf(CHANNEL, ['channels/adt-1/x.js', 'x']);
    await expect(readArchive(whole.subarray(0, 1024), 'channels', 'channel.json')).rejects.toThrow('its end is missing');
    const inside = await tarOf(CHANNEL, ['channels/adt-1/x.js', Buffer.alloc(4096)]);
    const cut = inside.subarray(0, inside.length - 3072);
    expect(cut.subarray(-1024).every((byte) => byte === 0)).toBe(true);
    await expect(readArchive(cut, 'channels', 'channel.json')).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('not a tar that can be read') as string });
    await expect(readArchive(Buffer.from('{}'), 'channels', 'channel.json')).rejects.toThrow('not a tar');
    await expect(readArchive(Buffer.alloc(0), 'channels', 'channel.json')).rejects.toThrow('not a tar');
  });
});
