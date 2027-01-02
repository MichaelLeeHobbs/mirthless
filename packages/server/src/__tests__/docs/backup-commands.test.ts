// The documented backups could not be restored (#361): `docker exec -t` gave pg_dump a TTY,
// which wrote every newline byte of the binary dump as CR LF, and pg_dump still exited 0.
// GitHub Actions also runs the scripts and the commands as the pages print them. Elsewhere
// that needs BACKUP_DOCS_DOCKER=1, since it starts a container.

import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNIT_WAIT } from '../../../../test-limits.js';
import { REPO_ROOT, readRepoFile } from '../../../test/markdown.js';

const BACKUP_PAGE = 'docs/ops/backup-restore.md';
const UPGRADE_PAGE = 'docs/ops/upgrade.md';
const EXAMPLE_DUMP = '/backups/galvanigraph-20260712-020000.dump';
const RUN_DOCKER = process.env['GITHUB_ACTIONS'] === 'true' || process.env['BACKUP_DOCS_DOCKER'] === '1';

function fences(page: string): readonly string[] {
  return [...readRepoFile(page).replaceAll('\r\n', '\n').matchAll(/^ *```[^\n]*\n([\s\S]*?)^ *```$/gm)].map((m) => m[1] ?? '');
}

function fenceWith(page: string, text: string): string {
  const found = fences(page).filter((f) => f.includes(text));
  expect(found, `one block in ${page} with: ${text}`).toHaveLength(1);
  return found[0] ?? '';
}

const IMAGE = /postgres:[\w.-]+/;

describe('the backup pages and scripts', () => {
  it('leave pg_dump to docker/backup.sh, so nobody pastes a command that gives it a TTY', () => {
    const pages = readdirSync(join(REPO_ROOT, 'docs/ops'), { encoding: 'utf8', recursive: true }).filter((f) => f.endsWith('.md')).map((f) => `docs/ops/${f}`);
    const commands = pages.flatMap((page) => readRepoFile(page).split('\n').filter((line) => /\bpg_dump(?:all)?\s+-/.test(line)));
    const blocks = pages.flatMap((page) => fences(page)).filter((block) => block.includes('pg_dump'));

    expect(pages.some((page) => page.includes('upgrade-notes')), 'the notes in the folder are read too').toBe(true);
    expect(commands).toEqual([]);
    expect(blocks).toEqual([]);
  });

  it('dump the whole database: an option of pg_dump could leave out messages, content or attachments without a word', () => {
    const dumps = readRepoFile('docker/backup.sh').split(/\r?\n/).filter((line) => line.includes('pg_dump '));
    expect(dumps).toEqual(['docker exec "$container" pg_dump -U "${POSTGRES_USER:-galvanigraph}" -d "${POSTGRES_DB:-galvanigraph}" -F c > "$file.partial"']);
  });

  it('check a dump with the version of Postgres that wrote it', () => {
    const production = IMAGE.exec(readRepoFile('docker/docker-compose.prod.yml'))?.[0];

    expect(production).toBeDefined();
    expect(/^image=(.+)$/m.exec(readRepoFile('docker/check-dump.sh'))?.[1]).toBe(production);
  });

  it('keep the backup before an upgrade in a block of its own, apart from the commands that migrate', () => {
    expect(fenceWith(UPGRADE_PAGE, 'docker/backup.sh').trim()).toBe('sh docker/backup.sh /pre-upgrade-backups');
  });

  it('schedule the backup with a line cron runs whole', () => {
    const line = fenceWith(BACKUP_PAGE, '* * *').trim();

    expect(line).toMatch(/^\d+ \d+ \* \* \* sh /);
    expect(line, 'one line, and cron ends the command at a %').not.toMatch(/[\n%]/);
  });
});

describe.skipIf(!RUN_DOCKER)('the documented backups, run against Postgres', { timeout: 120_000 }, () => {
  const container = `galvanigraph-backup-docs-${randomUUID()}`;
  let backups = '';

  interface Run {
    readonly status: number | null;
    readonly output: string;
  }

  function sh(command: string, env: Readonly<Record<string, string>> = {}): Run {
    const result = spawnSync('sh', ['-c', command], {
      cwd: REPO_ROOT, encoding: 'utf8', timeout: 110_000,
      // Git Bash on Windows would rewrite /dev/null in a container's arguments.
      env: { ...process.env, MSYS_NO_PATHCONV: '1', DB_CONTAINER: container, ...env },
    });
    if (result.error) throw result.error;
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  }

  function ok(command: string): string {
    const run = sh(command);
    expect(run.status, `${command}\n${run.output}`).toBe(0);
    return run.output;
  }

  /** The restore drops the database it runs against, so a docker command may only reach the throwaway container. */
  function documented(command: string): string {
    const aimed = command
      .replaceAll(EXAMPLE_DUMP, `${backups}/example.dump`).replaceAll('/backups', backups).replaceAll('/pre-upgrade-backups', `${backups}/pre-upgrade`)
      .replaceAll('/opt/galvanigraph', REPO_ROOT.replaceAll('\\', '/'))
      .replaceAll('galvanigraph-db-prod', container)
      .replaceAll(/docker compose [^&\n]*/g, 'true ');
    const rest = aimed.replaceAll(`docker exec ${container} `, '').replaceAll(`docker exec -i ${container} `, '');
    if (/\bdocker(?:-compose)?\s|DB_CONTAINER=/.test(rest)) throw new Error(`A docker command outside the throwaway container:\n${aimed}`);
    const paths = rest.replaceAll(backups, '<backups>').replaceAll(REPO_ROOT.replaceAll('\\', '/'), '<checkout>');
    if (/(?:^|[\s"'=])\/\w/.test(paths)) throw new Error(`A path outside the test's directory:\n${aimed}`);
    return aimed;
  }

  function sql(query: string): string {
    return ok(`docker exec ${container} psql -At -v ON_ERROR_STOP=1 -U galvanigraph -d galvanigraph -c "${query}"`).trim();
  }

  function fingerprint(): string {
    return sql("SELECT count(*), md5(string_agg(body || encode(raw, 'hex'), '' ORDER BY id)) FROM channels");
  }

  const path = (file: string): string => join(backups, file);
  const age = (file: string, days: number): void => { utimesSync(path(file), new Date(), new Date(Date.now() - days * 86_400_000)); };
  const repairExample = (): Run => sh(documented(fenceWith(BACKUP_PAGE, 'docker/repair-dump.sh')));
  const check = (file: string): Run => sh(`sh docker/check-dump.sh "${backups}/${file}"`);
  /** Runs a command with `docker` replaced by a shell script, in which $DOCKER is the real one, and without its pauses. */
  function withDocker(script: string, command: string): Run {
    return sh(replacingDocker(script, command));
  }
  function replacingDocker(script: string, command: string): string {
    mkdirSync(path('bin'), { recursive: true });
    writeFileSync(path('bin/docker'), `#!/bin/sh\necho "$1" >> "$0.calls"\n${script}\n`, { mode: 0o755 });
    writeFileSync(path('bin/sleep'), '#!/bin/sh\n', { mode: 0o755 });
    return `DOCKER=$(command -v docker) && export DOCKER && bin=$(cd "${backups}/bin" && pwd) && PATH="$bin:$PATH" && ${command}`;
  }
  function checkWithDocker(script: string): Run {
    writeFileSync(path('any.dump'), 'x');
    return withDocker(script, `sh docker/check-dump.sh "${backups}/any.dump"`);
  }
  const LOST = "{ echo 'read unix @->/run/docker.sock: read: connection reset by peer' >&2; exit 1; }";
  const NEVER_CHECKED = `case $1 in run) ${LOST} ;; esac; exec "$DOCKER" "$@"`;
  const dumps = (): readonly string[] => readdirSync(backups).filter((f) => f !== 'bin');
  const cron = (): string => documented(fenceWith(BACKUP_PAGE, '* * *').trim().replace(/^(?:\S+ ){5}/, ''));

  function newDump(folder = ''): string {
    const files = readdirSync(path(folder)).filter((f) => /^galvanigraph-\d{8}-\d{6}\.dump$/.test(f));
    expect(files).toHaveLength(1);
    return files[0] ?? '';
  }

  function restoreExample(): void {
    const output = ok(documented(fenceWith(BACKUP_PAGE, 'DROP DATABASE')));
    expect(output).toContain('restored:');
  }

  /** A dump as `docker exec` without -t writes it. */
  function goodDump(): Buffer {
    ok(`docker exec ${container} pg_dump -U galvanigraph -d galvanigraph -F c > "${backups}/good.dump"`);
    return readFileSync(path('good.dump'));
  }

  function throughTty(dump: Buffer): Buffer {
    const out: number[] = [];
    for (const byte of dump) {
      if (byte === 0x0a) out.push(0x0d);
      out.push(byte);
    }
    return Buffer.from(out);
  }

  /** The archive header holds sec, min, hour, day, month (from 0) and year, each as a sign byte and four bytes, low first. */
  function dumpedIn(dump: Buffer, month: number): Buffer {
    expect([...dump.subarray(5, 7)], 'archive version the offsets are for').toEqual([1, 16]);
    expect(dump.readInt32LE(38)).toBe(new Date().getUTCFullYear() - 1900);
    const copy = Buffer.from(dump);
    [30, 30, 12, 15, month].forEach((value, i) => copy.writeInt32LE(value, 13 + i * 5));
    return copy;
  }

  /** After the year come the DST flag, three strings (length, then bytes) and the number of entries. */
  function withoutEntries(dump: Buffer): Buffer {
    const copy = Buffer.from(dump);
    let at = 47;
    for (let i = 0; i < 3; i++) at += 5 + copy.readInt32LE(at + 1);
    expect(copy.readInt32LE(at + 1)).toBeGreaterThan(0);
    expect(copy.readInt32LE(at + 1)).toBeLessThan(100);
    copy.writeInt32LE(0, at + 1);
    return copy;
  }

  const JULY = 6;
  const NOVEMBER = 10;

  beforeAll(async () => {
    backups = mkdtempSync(join(tmpdir(), 'backup-docs-')).replaceAll('\\', '/');
    const image = IMAGE.exec(readRepoFile('docker/docker-compose.prod.yml'))?.[0] ?? '';
    ok(`docker image inspect ${image} > /dev/null 2>&1 || docker pull -q ${image}`);
    const env = '-e POSTGRES_USER=galvanigraph -e POSTGRES_PASSWORD=throwaway -e POSTGRES_DB=galvanigraph';
    ok(`docker run -d --rm --name ${container} ${env} ${image}`);
    // Over TCP: the server the image starts to initialise listens on its socket only.
    await vi.waitFor(() => { ok(`docker exec ${container} pg_isready -h 127.0.0.1 -U galvanigraph`); }, { timeout: 60_000, interval: 500 });
  }, 300_000);

  afterAll(() => {
    sh(`docker rm -f -v ${container}`);
    rmSync(backups, { recursive: true, force: true });
  }, 120_000);

  beforeEach(() => {
    for (const entry of readdirSync(backups)) rmSync(path(entry), { recursive: true });
    sql(`DROP TABLE IF EXISTS channels;
      CREATE TABLE channels (id int PRIMARY KEY, body text, raw bytea);
      INSERT INTO channels SELECT g, 'line ' || g || E'\\n' || random(), sha256(g::text::bytea) FROM generate_series(1, 5000) g`);
  }, 120_000);

  it('the recommended backup restores every row', () => {
    const before = fingerprint();

    mkdirSync(path('pre-upgrade'));

    expect(ok(documented(fenceWith(UPGRADE_PAGE, 'docker/backup.sh')))).toContain('dump OK');
    writeFileSync(path('example.dump'), readFileSync(path(`pre-upgrade/${newDump('pre-upgrade')}`)));
    sql('TRUNCATE channels');
    restoreExample();

    expect(before).toMatch(/^5000\|/);
    expect(fingerprint()).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('only the user who ran the backup can read it', () => {
    ok(`sh docker/backup.sh "${backups}"`);

    expect(statSync(path(newDump())).mode & 0o777).toBe(0o600);
  });

  it('a backup that fails leaves no file and prints no go-ahead', () => {
    const run = sh(`sh docker/backup.sh "${backups}"`, { DB_CONTAINER: `${container}-missing` });

    expect(run.status).not.toBe(0);
    expect(run.output).not.toContain('dump OK');
    expect(readdirSync(backups)).toEqual([]);
  });

  it('a backup of a database without the GalvaniGraph tables is refused', () => {
    const run = sh(`sh docker/backup.sh "${backups}"`, { POSTGRES_DB: 'postgres' });

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('NOT OK');
    expect(readdirSync(backups)).toEqual([]);
  });

  it('the cron job deletes only dumps past their age, and none when the backup fails', () => {
    const kept = ['galvanigraph-recent.dump', 'galvanigraph-recent.dump.unchecked', 'galvanigraph-old.dump.gpg', 'galvanigraph-old.dump.repaired', 'pre-upgrade/galvanigraph-old.dump'];
    mkdirSync(path('pre-upgrade'));
    const deleted = ['galvanigraph-old.dump', 'galvanigraph-old.dump.unchecked'];
    for (const file of [...kept, ...deleted]) {
      writeFileSync(path(file), 'x');
      age(file, file.includes('recent') ? 10 : 30);
    }

    expect(sh(cron(), { DB_CONTAINER: `${container}-missing` }).status).not.toBe(0);
    expect(deleted.filter((file) => existsSync(path(file)))).toEqual(deleted);

    ok(cron());
    expect(deleted.filter((file) => existsSync(path(file)))).toEqual([]);
    expect(kept.filter((file) => !existsSync(path(file)))).toEqual([]);
    newDump();
  });

  it('the check accepts a whole dump and refuses a cut or empty one', () => {
    const dump = goodDump();
    writeFileSync(path('cut.dump'), dump.subarray(0, Math.floor(dump.length * 0.9)));
    writeFileSync(path('empty.dump'), '');

    expect(check('good.dump')).toMatchObject({ status: 0, output: expect.stringContaining('dump OK') as string });
    for (const file of ['cut.dump', 'empty.dump', 'missing.dump']) {
      const run = check(file);
      expect(run.status, file).not.toBe(0);
      expect(run.output, file).not.toContain('dump OK');
    }
  });

  it.each([['July', JULY], ['November', NOVEMBER]])('the check refuses a dump taken through a TTY in %s', (_name, month) => {
    writeFileSync(path('tty.dump'), throughTty(dumpedIn(goodDump(), month)));

    const run = check('tty.dump');

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('NOT OK');
  });

  it('the check refuses a dump that pg_restore reads as an empty archive, as it does some taken through a TTY', () => {
    writeFileSync(path('no-entries.dump'), withoutEntries(goodDump()));

    expect(sh(`docker exec -i ${container} pg_restore -f /dev/null < "${backups}/no-entries.dump"`).status).toBe(0);
    const run = check('no-entries.dump');

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('NOT OK');
  });

  it.each([
    ['could not run it', 'exit 125'],
    ['lost the connection', LOST],
    ['lost the connection after pg_restore had ended', `printf '\\npg_restore exited 1\\n'; ${LOST}`],
    ['ended without the whole answer', "echo '; the first line of a list'"],
    ['had pg_restore killed', "printf '\\npg_restore exited 137\\n'"],
  ])('the check does not call a dump damaged when Docker %s, each time it is asked', (_what, docker) => {
    const run = checkWithDocker(docker);

    expect(run.status).toBe(2);
    expect(run.output).toContain('says nothing about');
    expect(run.output).not.toMatch(/dump OK|NOT OK/);
    expect(readFileSync(path('bin/docker.calls'), 'utf8')).toBe('run\nrm\nrun\nrm\nrun\nrm\n');
  });

  it('the check gives up on a Docker client that never ends, each time it is asked, and removes its container (#914)', () => {
    mkdirSync(path('bin'));
    // The limit is the script's own, and only the wait for it is shorter.
    writeFileSync(path('bin/timeout'), '#!/bin/sh\necho "$*" >> "$0.calls"\nshift 3\nexec "$TIMEOUT" -k 1 1 "$@"\n', { mode: 0o755 });
    writeFileSync(path('any.dump'), Buffer.alloc(2_500_000));

    const run = withDocker(
      `echo "$1 $3" >> "$0.names"; trap '' TERM; exec tail -f /dev/null`,
      `TIMEOUT=$(PATH=\${PATH#*:} command -v timeout) && export TIMEOUT && sh docker/check-dump.sh "${backups}/any.dump"`,
    );

    expect(run.status).toBe(2);
    expect(run.output).toContain('had not ended after 602 seconds. This says nothing about');
    expect(run.output).not.toMatch(/dump OK|NOT OK/);
    const limits = readFileSync(path('bin/timeout.calls'), 'utf8').trim().split('\n').filter((line) => line.includes('docker run'));
    expect(limits).toEqual(Array.from({ length: 3 }, () => expect.stringMatching(/^-k 10 602 docker run /) as string));
    const calls = readFileSync(path('bin/docker.names'), 'utf8').trim().split('\n');
    const names = calls.filter((call) => call.startsWith('run ')).map((call) => call.slice(4));
    expect(new Set(names).size).toBe(3);
    expect(calls).toEqual(names.flatMap((name) => [`run ${name}`, `rm ${name}`]));
  });

  it.skipIf(process.platform === 'win32').each([
    ['sh', 'run', 'SIGINT', 'its process group'],
    ['bash', 'run', 'SIGINT', 'its process group'],
    ['sh', 'run', 'SIGTERM', 'it alone'],
    ['bash', 'run', 'SIGTERM', 'it alone'],
    ['sh', 'rm', 'SIGINT', 'its process group'],
    ['bash', 'rm', 'SIGINT', 'its process group'],
  ] as const)('the check, run by %s and stopped during docker %s by a %s to %s, tries no more and leaves no client and no container (#914)', async (shell, during, signal, target) => {
    writeFileSync(path('any.dump'), 'x');
    const docker = `echo "$$ $1 $3" >> "$0.clients"; case $1 in ${during}) ${during === 'run' ? 'exec tail -f /dev/null' : '/bin/sleep 1'} ;; *) exit 1 ;; esac`;
    const clients = (): readonly string[][] => (existsSync(path('bin/docker.clients')) ? readFileSync(path('bin/docker.clients'), 'utf8').trim().split('\n').map((line) => line.split(' ')) : []);
    const script = spawn('sh', ['-c', replacingDocker(docker, `exec ${shell} docker/check-dump.sh "${backups}/any.dump"`)], { cwd: REPO_ROOT, detached: true, stdio: 'ignore' });
    const ended = once(script, 'exit');
    const pid = script.pid ?? 0;
    expect(pid).toBeGreaterThan(0);
    try {
      await vi.waitFor(() => { expect(clients().at(-1)?.[1]).toBe(during); }, UNIT_WAIT);
      process.kill(target === 'it alone' ? pid : -pid, signal);

      expect(await ended).toEqual([1, null]);
      const [first, ...later] = clients();
      expect(first?.[1]).toBe('run');
      expect(later.length).toBeGreaterThan(0);
      expect(later.map(([, ...call]) => call)).toEqual(later.map(() => ['rm', first?.[2]]));
      await vi.waitFor(() => { expect(() => process.kill(Number(first?.[0]), 0)).toThrow('ESRCH'); }, UNIT_WAIT);
    } finally {
      for (const client of [[String(-pid)], ...clients()]) {
        try { process.kill(Number(client[0]), 'SIGKILL'); } catch { /* It has ended. */ }
      }
    }
  });

  it('the check says so when there is no timeout command (#914)', () => {
    writeFileSync(path('any.dump'), 'x');

    const run = withDocker('exit 125', `shell=$(command -v sh) && PATH="$bin" && "$shell" docker/check-dump.sh "${backups}/any.dump"`);

    expect(run).toEqual({ status: 2, output: `The check could not be run: there is no timeout command (GNU coreutils) on the PATH. This says nothing about ${backups}/any.dump\n` });
    expect(existsSync(path('bin/docker.calls'))).toBe(false);
  });

  it('the check refuses an empty dump without Docker (#914)', () => {
    writeFileSync(path('empty.dump'), '');

    const run = withDocker('exit 125', `sh docker/check-dump.sh "${backups}/empty.dump"`);

    expect(run).toEqual({ status: 1, output: `${backups}/empty.dump: NOT OK, pg_restore could not read it\n` });
    expect(existsSync(path('bin/docker.calls'))).toBe(false);
  });

  it('the check sends all of the dump also when pg_restore stops reading, which resets the connection of a client that is still sending', () => {
    mkdirSync(path('bin'));
    writeFileSync(path('bin/pg_restore'), "#!/bin/sh\necho '1; 0 0 TABLE DATA public channels x'\n", { mode: 0o755 });

    const run = checkWithDocker(`until [ "$1" != "\${1#postgres:}" ]; do shift; done; shift; "$@"; [ "$(wc -c)" -eq 0 ] || ${LOST}`);

    expect(run).toMatchObject({ status: 0, output: expect.stringContaining('dump OK') as string });
  });

  it.each([['reading the dump', 1], ['listing it', 2]])('the check asks again after a connection lost while %s', (_when, call) => {
    goodDump();

    const run = withDocker(`[ "$(wc -l < "$0.calls")" -ne ${String(call)} ] || ${LOST}; exec "$DOCKER" "$@"`, `sh docker/check-dump.sh "${backups}/good.dump"`);

    expect(run).toMatchObject({ status: 0, output: expect.stringContaining('dump OK') as string });
  });

  it('a backup that could not be checked is kept, under a name that says so, and can be checked later', () => {
    const run = withDocker(NEVER_CHECKED, `sh docker/backup.sh "${backups}"`);

    expect(run.status).toBe(2);
    expect(run.output).not.toMatch(/dump OK|NOT OK/);
    expect(dumps()).toEqual([expect.stringMatching(/^galvanigraph-\d{8}-\d{6}\.dump\.unchecked$/)]);
    const [file = ''] = dumps();
    expect(run.output).toContain(`sh docker/check-dump.sh "${backups}/${file}"`);
    if (process.platform !== 'win32') expect(statSync(path(file)).mode & 0o777).toBe(0o600);
    expect(check(file)).toMatchObject({ status: 0, output: expect.stringContaining('dump OK') as string });
  });

  it.each([['backup.sh', ''], ['repair-dump.sh', '/example.dump']])('%s fails when the check beside it is an older one, which leaves the dump under its first name', (script, argument) => {
    writeFileSync(path('example.dump'), throughTty(goodDump()));
    mkdirSync(path('scripts'));
    writeFileSync(path(`scripts/${script}`), readRepoFile(`docker/${script}`));
    writeFileSync(path('scripts/check-dump.sh'), 'echo "dump OK: $1"\n');

    const run = sh(`sh "${backups}/scripts/${script}" "${backups}${argument}"`);

    expect(run).toMatchObject({ status: 1, output: expect.stringContaining('was not kept') as string });
  });

  it('a repaired dump that could not be checked is kept, under a name that says so', () => {
    const original = goodDump();
    writeFileSync(path('example.dump'), throughTty(original));

    expect(withDocker(NEVER_CHECKED, `sh docker/repair-dump.sh "${backups}/example.dump"`).status).toBe(2);

    expect(dumps()).toEqual(['example.dump', 'example.dump.repaired.unchecked', 'good.dump']);
    expect(readFileSync(path('example.dump.repaired.unchecked')).equals(original)).toBe(true);
    expect(repairExample()).toMatchObject({ status: 1, output: expect.stringContaining('already exists') as string });
  });

  it('the check refuses a dump whose contents could not be listed to the end', () => {
    const run = checkWithDocker("case $* in *--list) echo '1; 0 0 TABLE DATA public channels x'; printf '\\npg_restore exited 1\\n' ;; *) printf '\\npg_restore exited 0\\n' ;; esac");

    expect(run.status).toBe(1);
    expect(run.output).toContain('NOT OK');
  });

  it.each([['July', JULY], ['November', NOVEMBER]])('the documented repair undoes the damage to a dump taken in %s exactly', (_name, month) => {
    const original = dumpedIn(goodDump(), month);
    writeFileSync(path('example.dump'), throughTty(original));

    expect(repairExample()).toMatchObject({ status: 0, output: expect.stringContaining('dump OK') as string });

    expect(readFileSync(path('example.dump.repaired')).equals(original)).toBe(true);
    expect(readFileSync(path('example.dump')).equals(throughTty(original))).toBe(true);
  });

  it('the damage the repair undoes is the one a TTY does', () => {
    ok(`docker exec -t ${container} pg_dump -U galvanigraph -d galvanigraph -F c > "${backups}/example.dump"`);

    expect(repairExample()).toMatchObject({ status: 0, output: expect.stringContaining('dump OK') as string });
  });

  it('the documented repair leaves a good dump alone', () => {
    const dump = goodDump();
    writeFileSync(path('example.dump'), dump);

    const run = repairExample();

    expect(run.status).not.toBe(0);
    expect(run.output).toContain('leave it as it is');
    expect(run.output).not.toContain('dump OK');
    expect(readdirSync(backups).filter((f) => f.startsWith('example'))).toEqual(['example.dump']);
    expect(readFileSync(path('example.dump')).equals(dump)).toBe(true);
  });

  it('a repair run again, or without its original, leaves the repaired dump alone', () => {
    writeFileSync(path('example.dump'), throughTty(goodDump()));
    expect(repairExample().status).toBe(0);
    const repaired = readFileSync(path('example.dump.repaired'));

    expect(repairExample().status).not.toBe(0);
    rmSync(path('example.dump'));
    expect(repairExample().status).not.toBe(0);

    expect(readFileSync(path('example.dump.repaired')).equals(repaired)).toBe(true);
  });

  it('a repair of a file that is not there writes nothing', () => {
    expect(repairExample().output).toContain('cannot be read');

    expect(readdirSync(backups)).toEqual([]);
  });

  it('a repair that does not give a readable dump leaves only the original', () => {
    const dump = goodDump();
    writeFileSync(path('example.dump'), throughTty(dump.subarray(0, Math.floor(dump.length * 0.9))));

    expect(repairExample().status).not.toBe(0);

    expect(readdirSync(backups).filter((f) => f.startsWith('example'))).toEqual(['example.dump']);
  });

  it('the documented restore drops nothing when the dump is damaged', () => {
    const before = fingerprint();
    writeFileSync(path('example.dump'), throughTty(dumpedIn(goodDump(), NOVEMBER)));

    const run = sh(documented(fenceWith(BACKUP_PAGE, 'DROP DATABASE')));

    expect(run.status).not.toBe(0);
    expect(run.output).not.toContain('restored:');
    expect(fingerprint()).toBe(before);
  });
});
