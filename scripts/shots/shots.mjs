#!/usr/bin/env node
// Screenshots the web UI against the fake API in ./fixture.mjs; needs only `pnpm dev:web`.
// Exits 1 if any page threw, so a broken render is not mistaken for a picture.

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
// The built package, which `pnpm dev:web` already needs.
import { PERMISSIONS } from '../../packages/core-models/dist/index.js';
import { route, settings, REPLAY, REPLAYED_MESSAGE, TEST_CASES_RUN, TRIED_TEST_CASE, TRIED_WITHOUT_ALL } from './fixture.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const DEPLOYS_IMAGING = { permissions: ['channels:read', 'channels:deploy'], grants: [{ permission: 'channels:read', scope: 'all' }, { permission: 'channels:deploy', scope: ['g2'] }] };

const JOB_PATH = '/channels/c1/reprocess-jobs/latest';
const JOB = {
  id: 'j1', state: 'RUNNING', endReason: null, startedBy: 'kpatel', startedAt: '2026-10-26T13:20:00.000Z', endedAt: null, destinations: null, ratePerMinute: 60,
  total: 3120, done: 1204, failed: 2, ended: { error: 7, underWay: 1 }, waitsFor: null,
};
const REPROCESSES_IMAGING = { permissions: ['channels:read', 'messages:read', 'messages:reprocess'], grants: [{ permission: 'channels:read', scope: 'all' }, { permission: 'messages:read', scope: 'all' }, { permission: 'messages:reprocess', scope: ['g2'] }] };

const NEEDS_IDENTITY = { status: 401, code: 'REAUTH_REQUIRED', message: 'Confirm that it is you before you change who has access.' };
const mirthChannel = (id, name, more = {}) => ({ id, name, isHere: false, disabledInMirth: false, holds: [], warnings: [], drafts: [], outcome: null, ...more });
const mirthAnswer = (reports, more = {}) => ({
  convertResult: { reports, general: ['The channel group "Lab" is not made here: its channels join the group that new channels go to'] },
  importResult: { created: 0, updated: 0, skipped: 0, errors: [], notices: [] }, codeTemplates: { created: 0, updated: 0, skipped: 0 }, ...more,
});
const MIRTH_HELD = {
  holds: [
    'the source polls at a time of day in Mirth (03:00); set a polling interval here, then enable the channel',
    "scripts of it are drafts made from Mirth's, and someone has to check and accept each in the channel editor",
  ],
  warnings: ['its source reads text without a charset as UTF-8', 'the destination "Archive" keeps its connections open, where Mirth opens a new one for each message'],
  drafts: [{ name: 'Destination "To EHR" transformer step "Units"', left: 3 }, { name: 'Channel preprocessor script', left: 0 }],
};
const MIRTH_FILE = { upload: 'Lab Results.xml', text: '<channelGroup/>' };

// MUI puts a thin space before the asterisk.
const REQUIRED = (label) => `${label}${String.fromCharCode(0x2009)}*`;

// Add a page when it joins the visual language catalog; shoot() reads each target's fields.
const PAGES = {
  login: '/login',
  'login-unknown': '/login?sso=unknown',
  'login-refused': '/login?sso=failed',
  'login-ended': '/login?sso=ended',
  dashboard: '/',
  // GET /channel-groups/memberships fails: nothing offers to change a group (#459).
  'dashboard-groups-failed': { url: '/', fail: '/channel-groups/memberships' },
  'dashboard-failed': { url: '/', fail: '/channels/statistics' },
  'dashboard-tags-failed': { url: '/', fail: '/tags/assignments' },
  'traffic-failed': { url: '/messages', fail: '/messages' },
  'users-failed': { url: '/users', fail: '/users' },
  'change-group-failed': { url: '/', fail: '/channel-groups/memberships', click: [{ last: 'ADT Inbound - Epic', button: 'right' }, 'Change Group'] },
  'group-menu': { url: '/', click: 'Group actions for Imaging' },
  // A viewer has no New Group and no group menu; someone who deploys one group has its four actions (#605).
  'dashboard-viewer': { url: '/', user: { permissions: ['channels:read'], grants: [{ permission: 'channels:read', scope: 'all' }] } },
  'group-menu-deployer': {
    url: '/', click: 'Group actions for Imaging',
    user: DEPLOYS_IMAGING,
  },
  // The same person: a channel of another group has no actions, and cannot be deployed from a selection (#624).
  'channel-menu-deployer': { url: '/', click: [{ last: 'ADT Inbound - Epic', button: 'right' }], user: DEPLOYS_IMAGING },
  'selection-deployer': { url: '/', click: ['flat view', 'Select ADT Inbound - Epic'], user: DEPLOYS_IMAGING },
  'group-edit': { url: '/', click: ['Group actions for Clinical', 'Edit'] },
  'group-delete': { url: '/', click: ['Group actions for Retired', 'Delete'] },
  'channel-group-failed': { url: '/channels/c1', fail: '/channel-groups/memberships' },
  'channel-new': '/channels/new',
  // One channel of the file was deleted here, one is refused (#489).
  'import-result': {
    url: '/', click: ['Import', { upload: 'channels.json' }, { last: 'Import' }],
    posts: {
      created: 2, updated: 0, skipped: 0,
      errors: ['Channel "ORU to Archive": not imported; it would replace a channel you cannot change'],
      notices: ['Channel "ADT to EHR" was deleted here on 2026-12-20 09:14 UTC and is back under its ID, with the messages that were kept, in the channel groups it was in. Messages not delivered yet: 14. Once it is deployed and started, it goes on with those its destinations can still take, however old they are'],
    },
  },
  'import-mirth': {
    url: '/', click: ['Import', MIRTH_FILE, 'Details of ORU Results to Archive and EHR'],
    posts: mirthAnswer([mirthChannel('c1', 'ADT Inbound', { isHere: true }), mirthChannel('c2', 'ORU Results to Archive and EHR', MIRTH_HELD), mirthChannel('c3', 'Old Orders', { disabledInMirth: true })]),
  },
  'import-mirth-result': {
    url: '/', click: ['Import', MIRTH_FILE, { last: 'Import' }],
    posts: mirthAnswer([
      mirthChannel('c1', 'ADT Inbound', { outcome: 'skipped' }), mirthChannel('c2', 'ORU Results to Archive and EHR', { ...MIRTH_HELD, outcome: 'created' }),
      mirthChannel('c3', 'Old Orders', { disabledInMirth: true, outcome: 'updated' }), mirthChannel('c4', 'Billing', { outcome: 'failed' }),
    ], {
      importResult: { created: 1, updated: 1, skipped: 1, errors: ['Channel "Billing": not imported; it would replace a channel you cannot change'], notices: [] },
    }),
  },
  'channel-editor': '/channels/c1',
  // Imported from Mirth and held, with the reasons in its description.
  'channel-held': '/channels/c6',
  'channel-drafts': { url: '/channels/c12', click: ['Source', 'Source Transformer'] },
  'channel-draft-notice': { url: '/channels/c12', click: ['Source', 'Source Transformer', 'Units'] },
  'channel-draft-review': { url: '/channels/c12', click: ['Source', 'Source Transformer', 'Demographics', 'Review'] },
  'channel-storage': { url: '/channels/c1', click: 'Message Storage', scrollTo: 'Message Storage' },
  'channel-metadata-columns': { url: '/channels/c1', click: 'Metadata Columns (3)', scrollTo: 'Metadata Columns (3)' },
  'channel-destinations': { url: '/channels/c1', click: 'Destinations' },
  'channel-tests': { url: '/channels/c1', click: ['Tests', 'Run all'], posts: TEST_CASES_RUN },
  'channel-replay': { url: '/channels/c1', click: ['Tests', 'Compare'], posts: REPLAY, scrollTo: 'Compare stored messages' },
  'channel-replayed-message': { url: '/channels/c1', click: ['Tests', 'Compare', 'Message 48211'], posts: (path) => (path.endsWith('/replay') ? REPLAY : REPLAYED_MESSAGE) },
  'channel-tests-empty': { url: '/channels/c4', click: 'Tests' },
  'channel-tests-failed': { url: '/channels/c1', click: 'Tests', fail: '/channels/c1/test-cases' },
  'channel-test-case': { url: '/channels/c1', click: ['Tests', 'Update of an inpatient', 'Run'], posts: TRIED_TEST_CASE },
  'channel-test-result': { url: '/channels/c1', click: ['Tests', 'Update of an inpatient', 'Run'], posts: TRIED_TEST_CASE, scrollTo: 'What has to come out' },
  'channel-test-missing': { url: '/channels/c1', click: ['Tests', 'New test case', 'Run'], posts: TRIED_WITHOUT_ALL, scrollTo: 'Result' },
  'channel-test-made-up': { url: '/channels/c1', click: ['Tests', 'Update of an inpatient', 'Run', 'Expect the new value of To EHR: Content', 'Save test case'], posts: TRIED_TEST_CASE },
  'channel-access': { url: '/channels/c1', click: 'Access' },
  'destination-queue': { url: '/channels/c1', click: 'Destinations', scrollTo: 'Queue Settings' },
  'destination-tcp': { url: '/channels/c1', click: 'Destinations', scrollTo: 'Response Timeout (ms)' },
  'source-kafka': { url: '/channels/c8', click: 'Source' },
  'destination-amqp': { url: '/channels/c8', click: 'Destinations' },
  'source-email': { url: '/channels/c11', click: 'Source' },
  'source-email-pop3': { url: '/channels/c11', click: ['Source', { list: 'Protocol' }, 'POP3'] },
  'destination-smtp': { url: '/channels/c11', click: 'Destinations' },
  'source-javascript': { url: '/channels/c9', click: 'Source' },
  'source-database': { url: '/channels/c10', click: 'Source', scrollTo: 'Query' },
  'source-response': { url: '/channels/c4', click: 'Source', scrollTo: 'Response Settings' },
  'source-response-destination': { url: '/channels/c9', click: 'Source', scrollTo: 'Response Settings' },
  // The destination the channel answers from is removed: said there, and at the choice (#711).
  'response-destination-removed': { url: '/channels/c9', click: ['Destinations', 'remove destination'] },
  'source-response-removed': { url: '/channels/c9', click: ['Destinations', 'remove destination', 'add destination', 'Choose'], scrollTo: 'Response Settings' },
  // Switched off, the destination gives no answer.
  'source-response-disabled': { url: '/channels/c9', click: ['Destinations', { last: 'Enabled' }, 'Choose'], scrollTo: 'Response Settings' },
  'destination-javascript': { url: '/channels/c9', click: 'Destinations' },
  'source-delimited': { url: '/channels/c6', click: ['Source', 'Source Transformer'], scrollTo: 'Source Transformer' },
  'source-mapper': { url: '/channels/c1', click: ['Source', 'Source Transformer', 'Ordering facility'], scrollTo: 'Source Transformer' },
  'destination-template': { url: '/channels/c1', click: ['Destinations', 'Destination Transformer'], scrollTo: 'Destination Transformer' },
  'destination-builder': { url: '/channels/c1', click: ['Destinations', 'Destination Transformer', 'Last name'], scrollTo: 'Destination Transformer' },
  'source-hl7': { url: '/channels/c1', click: ['Source', 'Source Transformer'], scrollTo: 'HL7 v2 settings' },
  'destination-database': { url: '/channels/c6', click: 'Destinations', scrollTo: 'Connector Settings' },
  'source-file': { url: '/channels/c6', click: 'Source', scrollTo: 'Connector Settings' },
  'source-http': { url: '/channels/c4', click: 'Source', scrollTo: 'Connector Settings' },
  'source-http-sign-in': { url: '/channels/c4', click: 'Source', scrollTo: 'Read multipart forms into a JSON message of their parts' },
  'destination-http': { url: '/channels/c4', click: 'Destinations', scrollTo: 'Connector Settings' },
  'destination-http-form': { url: '/channels/c4', click: 'Destinations', scrollTo: 'Multipart form' },
  'destination-fhir': { url: '/channels/c4', click: ['Destinations', 'To FHIR Store'], scrollTo: 'Connector Settings' },
  'source-dicom': { url: '/channels/c5', click: 'Source', scrollTo: 'Connector Settings' },
  'source-dicom-with-message': { url: '/channels/c5', click: ['Source', 'Move', 'Delete with the message'], scrollTo: 'Connector Settings' },
  'destination-dicom': { url: '/channels/c5', click: 'Destinations', scrollTo: 'Connector Settings' },
  'destination-sftp': { url: '/channels/c7', click: 'Destinations', scrollTo: 'Connector Settings' },
  'message-browser': '/channels/c1/messages',
  'message-metadata-filter': {
    notOnPhone: 'the filters are behind a button there', url: '/channels/c1/messages', click: ['ACCESSION', { list: 'Metadata column' }, { last: 'MRN' }], fill: { 'MRN is': '4821330' },
  },
  // Names, escapes for what they mean, a Z segment and an embedded document (#351).
  'message-hl7': { url: '/channels/c1/messages', click: ['48211'], scrollTo: 'Fields' },
  'message-hl7-find': { url: '/channels/c1/messages', click: ['48211'], fill: { 'Find a field': 'OBX.5' }, scrollTo: 'Fields' },
  'message-hl7-text': { url: '/channels/c1/messages', click: ['48211', 'Text'], scrollTo: 'Fields' },
  // By field, and the same two as text (#834).
  'message-compare': { url: '/channels/c1/messages', click: ['48211', { list: 'Compare with' }, { last: 'Source: Transformed' }], scrollTo: 'Fields' },
  'message-compare-text': { url: '/channels/c1/messages', click: ['48211', { list: 'Compare with' }, { last: 'Source: Transformed' }, 'Text', { wait: /^\d+ changes$/ }], scrollTo: 'Fields' },
  'message-script-log': { url: '/channels/c1/messages', click: ['48210'] },
  'message-delete': { url: '/channels/c1/messages', click: ['48210', 'Delete'] },
  'message-delete-dicom': { url: '/channels/c5/messages', click: ['48210', 'Delete'] },
  'message-unread-answer': { url: '/channels/c1/messages', click: ['48210', 'To EHR', 'Response Error'] },
  'message-transformed-response': { url: '/channels/c1/messages', click: ['48210', 'To EHR', 'Transformed Response'] },
  'message-reprocess': { url: '/channels/c1/messages', click: 'Reprocess matching' },
  'message-reprocess-dry-run': {
    url: '/channels/c1/messages', click: ['Reprocess matching', 'Show what it would do', { wait: 'Type 3120 to confirm' }],
    posts: {
      items: 3120, messages: 3120, receivedFrom: '2026-10-25T06:12:00.000Z', receivedTo: '2026-10-26T13:40:00.000Z',
      destinations: [{ metaDataId: 1, name: 'To EHR', delivered: 48 }], leftOut: { IN_WORK: 3, OLDER_COPY: 112, REPROCESSED: 41, NOT_STORED: 9 },
      confirmed: { throughId: 48211, list: 'l', deployment: 'd' },
    },
  },
  'message-reprocess-running': { url: '/channels/c1/messages', gets: { [JOB_PATH]: JOB } },
  'message-reprocess-ended': { url: '/channels/c1/messages', gets: { [JOB_PATH]: { ...JOB, state: 'ENDED', endReason: 'DEPLOYED_ANEW', endedAt: '2026-10-26T13:58:00.000Z' } } },
  'message-reprocess-items': { url: '/channels/c1/messages', click: ['Show messages', { wait: '#48208' }], gets: { [JOB_PATH]: JOB } },
  // Someone who reprocesses the messages of another group than this channel's (#639).
  'message-other-group': { url: '/channels/c1/messages', click: '48210', user: REPROCESSES_IMAGING },
  'message-groups-failed': { url: '/channels/c1/messages', click: ['48210'], user: REPROCESSES_IMAGING, fail: '/channel-groups/memberships' },
  traffic: '/messages',
  alerts: '/alerts',
  users: '/users',
  // The first row is u1: someone else's account, then your own, which has no password field.
  'user-edit-role': { url: '/users', click: 'Edit user', user: { id: 'u9' } },
  'user-edit-self': { url: '/users', click: 'Edit user' },
  // The last row is a disabled account, whose email is locked.
  'user-edit-disabled': { url: '/users', click: { last: 'Edit user' } },
  'user-edit-links': { url: '/users', click: 'Edit user', user: { id: 'u9' }, scrollTo: 'Single sign-on' },
  // Enabling an account when the last check of who you are is old (D-631).
  'confirm-identity': { url: '/users', click: 'Enable svc-monitor', refused: NEEDS_IDENTITY },
  // The same for someone who can confirm at the sign-in provider too, or only there (D-634).
  'confirm-identity-provider': { url: '/users', click: 'Enable svc-monitor', refused: NEEDS_IDENTITY, gets: { '/auth/reauthenticate': { password: true, singleSignOn: { label: 'Sign in with your hospital account' } } } },
  'confirm-identity-no-password': { url: '/users', click: 'Enable svc-monitor', refused: NEEDS_IDENTITY, gets: { '/auth/reauthenticate': { password: false, singleSignOn: { label: 'Sign in with your hospital account' } } } },
  'identity-checked': '/identity-checked?outcome=confirmed&check=check.1',
  'user-create-link': { url: '/users', click: [{ last: 'Create User' }, 'Single sign-on only'] },
  // A scoped user whose temporary access ends in half an hour: the banner, and My access.
  'my-access': {
    url: '/',
    click: ['user menu', 'My access'],
    user: {
      role: 'Lab analyst',
      permissions: ['channels:read', 'messages:read', 'messages:reprocess'],
      grants: [
        { permission: 'channels:read', scope: 'all' },
        { permission: 'messages:read', scope: ['g1'] },
        { permission: 'messages:reprocess', scope: ['g1', 'g2'] },
      ],
      nextExpiryAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    },
  },
  // Disabling kpatel, who issued two working keys.
  'user-offboard': { url: '/users', click: 'Disable kpatel', user: { grants: [{ permission: 'channels:deploy', scope: 'all' }, { permission: 'channels:read', scope: 'all' }] } },
  roles: '/roles',
  'api-keys': '/api-keys',
  'role-editor': '/roles/r8',
  'role-admin-locked': '/roles/r1',
  'role-clone': '/roles/new?from=r4',
  events: '/events',
  'events-access': { url: '/events', click: 'Access records' },
  settings: '/settings',
  'settings-email': { url: '/settings', fill: { 'SMTP server': 'mail.hospital.example' }, scrollTo: 'smtp.port' },
  'settings-alerts': { url: '/settings', scrollTo: 'smtp.auth_pass' },
  'settings-single-sign-on': { url: '/settings', scrollTo: 'Single sign-on' },
  'single-sign-on-edit': { url: '/settings', click: 'Edit' },
  'single-sign-on-issuer': { url: '/settings', click: 'Edit', fill: { [REQUIRED('Issuer')]: 'https://id.hospital.example' } },
  'settings-conflict': {
    url: '/settings', scrollTo: 'General', click: [{ fill: 'Server name', with: 'GalvaniGraph (prod)' }, 'Save changes'],
    refused: { status: 409, code: 'CONFLICT', message: 'Setting "general.server_name" has been modified by another user' },
    getsAfter: { '/settings': settings.map((s) => (s.key === 'general.server_name' ? { ...s, value: 'GalvaniGraph (test lab)', revision: 2 } : s)) },
  },
  'settings-edited': { url: '/settings', fill: { 'Server name': 'GalvaniGraph (prod)', Port: '70000' } },
  system: '/system',
  'system-logs': '/system/logs',
  'system-pruner': '/system/pruner',
  'system-pruner-conflict': {
    url: '/system/pruner', click: [{ fill: 'Cron Expression', with: '0 1 * * *' }, 'Save Schedule'],
    refused: { status: 409, code: 'CONFLICT', message: 'Setting "pruner.cron_expression" has been modified by another user' },
    getsAfter: { '/admin/prune/schedule': { enabled: true, cronExpression: '0 4 * * *', revisions: { enabled: 1, cronExpression: 2 }, lastRunAt: null, lastRunResult: null } },
  },
  'system-pruner-deployer': { url: '/system/pruner', user: { permissions: ['system:info'], grants: [{ permission: 'system:info', scope: 'all' }] } },
  'system-pruner-failed': { url: '/system/pruner', fail: '/admin/prune/schedule' },
  'system-pruner-purge': { url: '/system/pruner', click: 'Delete messages' },
  'system-pruner-run': { url: '/system/pruner', click: 'Run Now' },
  // Each export and the backup ask for a reason first (D-318).
  'backup-reason': { url: '/system/backup', click: 'Download Backup' },
  'message-export-reason': { url: '/channels/c1/messages', click: ['Export', 'Export as CSV'] },
  'events-export-reason': { url: '/events', click: 'Export' },
  tags: '/tags',
  'alert-editor': '/alerts/a1',
  'alert-regex-error': { url: '/alerts/a1', fill: { 'Regex Filter (optional)': '[unclosed' } },
  'alert-queue': { url: '/alerts/a2', scrollTo: 'Trigger' },
  'alert-active-hours': { url: '/alerts/a3', scrollTo: 'Trigger' },
  'alert-error-rate': { url: '/alerts/a4', scrollTo: 'Trigger' },
  'alert-certificate': { url: '/alerts/a6', scrollTo: 'Trigger' },
  'alert-channels': { url: '/alerts/a1', scrollTo: 'Trigger' },
  'alert-actions': { url: '/alerts/a1', scrollTo: 'Actions' },
  'alert-webhook': { url: '/alerts/a5', scrollTo: 'Actions' },
  'alert-templates': { url: '/alerts/a1', keys: 'End' },
  'code-templates': '/code-templates',
  'code-templates-failed': { url: '/code-templates', fail: '/code-templates/libraries' },
  'code-template': { url: '/code-templates', click: 'getPatientName' },
  'library-links': { url: '/code-templates', click: 'Edit library' },
  'global-scripts': '/global-scripts',
  // Two editors with different declarations: the one not focused says types are checked when you click in.
  'channel-scripts': { url: '/channels/c1', click: ['Scripts', 'Deploy Script', 'Preprocessor'] },
  // Someone who deploys the channels of another group than this one's, and changes none (#660).
  'channel-source-other-group': { url: '/channels/c1', click: 'Source', scrollTo: 'Test Connection', user: DEPLOYS_IMAGING },
  'channel-scripts-other-group': { url: '/channels/c1', click: ['Scripts', 'Deploy Script'], user: DEPLOYS_IMAGING },
  'channel-scripts-no-templates': { url: '/channels/c1', click: ['Scripts', 'Deploy Script', 'logger'], fail: '/code-templates', failText: 'Checked without templates' },
  resources: '/resources',
  'resource-edit': { url: '/resources', click: 'Edit resource' },
  'resource-edit-failed': { url: '/resources', click: 'Edit resource', fail: '/resources/r1' },
  collections: '/collections',
  'collection-records': '/collections/k1/records',
  'collection-record-edit': { url: '/collections/k1/records', click: 'ACC20480' },
  datasources: '/datasources',
  // Another host asks for the password again (D-409).
  'datasource-edit': { url: '/datasources', click: 'Edit data source', fill: { Host: 'billing-db-2.example.test' } },
  'global-map': '/global-map',
  'config-map': '/config-map',
  certificates: '/certificates',
  'certificate-edit': { url: '/certificates', click: 'Edit certificate' },
  extensions: '/extensions',
  'message-generator': '/tools/message-generator',
  'jump-to': { url: '/', keys: 'Control+k', type: 'ad' },
  'jump-to-failed': { url: '/code-templates', keys: 'Control+k', type: 'ad', fail: '/channels' },
};

const VARIANTS = {
  light: { mode: 'light', viewport: { width: 1440, height: 900 } },
  dark: { mode: 'dark', viewport: { width: 1440, height: 900 } },
  phone: { mode: 'light', viewport: { width: 390, height: 844 }, isMobile: true, deviceScaleFactor: 2 },
};

const { values: opts } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://localhost:5173' },
    out: { type: 'string', default: path.join(ROOT, 'shots') },
    only: { type: 'string' },
    variants: { type: 'string', default: 'light,dark,phone' },
  },
});

function allPermissions() {
  return Object.values(PERMISSIONS);
}

const AUTH = {
  user: { id: 'u1', username: 'admin', email: 'admin@example.test', role: 'admin', permissions: allPermissions() },
  accessToken: 'shots-fake-token',
  mustChangePassword: false,
};

async function launch() {
  try {
    return await chromium.launch();
  } catch (err) {
    // Cloud sandboxes ship a browser at a fixed path instead of Playwright's cache.
    if (process.env.CHROMIUM_PATH) return chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
    throw err;
  }
}

async function shoot(browser, name, target, variantName) {
  const { url, keys, type, click, fill, scrollTo, user, fail, failText, posts, refused, gets, getsAfter } = typeof target === 'string' ? { url: target } : target;
  const auth = user ? { ...AUTH, user: { ...AUTH.user, ...user } } : AUTH;
  const v = VARIANTS[variantName];
  const context = await browser.newContext({
    viewport: v.viewport, isMobile: v.isMobile ?? false, deviceScaleFactor: v.deviceScaleFactor ?? 1, reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  const problems = [];
  let changed = false;
  page.on('pageerror', (e) => problems.push(`EXC ${e.message.slice(0, 200)}`));
  // The realtime socket has no fake server, so its connection errors are expected noise.
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().includes('socket.io') && !(fail && m.text().includes('status of 500')) && !(refused && m.text().includes(`status of ${String(refused.status)}`))) problems.push(`ERR ${m.text().slice(0, 200)}`);
  });
  await page.route('**/socket.io/**', (r) => r.abort());
  // page.route does not see websockets. Without this the dev server proxies the
  // socket to whatever listens on port 3000, which refuses the fake token and
  // signs the page out.
  await page.routeWebSocket('**/socket.io/**', (ws) => { ws.close(); });
  await page.route('**/api/v1/**', async (r) => {
    const u = new URL(r.request().url());
    if (fail && u.pathname.endsWith(fail)) return r.fulfill({ status: 500, json: { success: false, error: { code: 'INTERNAL', message: 'Internal server error' } } });
    if (r.request().method() !== 'GET') changed = true;
    if (refused && r.request().method() !== 'GET') return r.fulfill({ status: refused.status, json: { success: false, error: { code: refused.code, message: refused.message } } });
    if (r.request().method() !== 'GET') return r.fulfill({ json: { success: true, data: (typeof posts === 'function' ? posts(u.pathname) : posts) ?? null } });
    const given = Object.entries((changed ? getsAfter : undefined) ?? gets ?? {}).find(([end]) => u.pathname.endsWith(end));
    const data = given ? given[1] : route(u.pathname, u.search);
    return r.fulfill({ json: { success: true, data: data === undefined ? [] : data } });
  });
  const signedIn = !url.startsWith('/login');
  await page.addInitScript(([auth, mode]) => {
    localStorage.setItem('galvanigraph_theme', mode);
    if (auth) localStorage.setItem('galvanigraph_auth', JSON.stringify(auth));
  }, [signedIn ? auth : null, v.mode]);
  await page.goto(opts.base + url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  if (keys) await page.keyboard.press(keys);
  if (type) await page.keyboard.type(type);
  for (const step of [click ?? []].flat()) {
    if (step.upload) {
      await page.locator('input[type="file"]').setInputFiles({ name: step.upload, mimeType: 'application/json', buffer: Buffer.from(step.text ?? '{"channels":[{},{},{}]}') });
      await page.waitForTimeout(200);
      continue;
    }
    if (step.fill) {
      await page.getByLabel(step.fill, { exact: true }).fill(step.with);
      continue;
    }
    if (step.wait) {
      await page.getByText(step.wait).first().waitFor();
      continue;
    }
    if (step.list) {
      await page.getByRole('combobox', { name: step.list, exact: true }).click();
      await page.waitForTimeout(200);
      continue;
    }
    const label = step.last ?? step;
    const byText = page.getByText(label, { exact: true });
    const found = (await byText.count()) > 0 ? byText : page.getByLabel(label, { exact: true });
    await (step.last ? found.last() : found.first()).click({ button: step.button ?? 'left' });
    await page.waitForTimeout(200);
  }
  for (const [label, value] of Object.entries(fill ?? {})) await page.getByLabel(label, { exact: true }).fill(value);
  if (scrollTo) await page.getByText(scrollTo, { exact: true }).first().evaluate((el) => { el.scrollIntoView({ block: 'start' }); });
  // A failed query is tried twice before the page says so.
  if (fail) await (failText ? page.getByText(failText).last() : page.getByRole('button', { name: 'Retry' }).last()).scrollIntoViewIfNeeded();
  if (keys || type || click || fill || scrollTo) await page.waitForTimeout(300);
  const file = path.join(opts.out, `${name}.${variantName}.png`);
  await page.screenshot({ path: file });
  await context.close();
  return { file, problems };
}

const pages = opts.only ? opts.only.split(',') : Object.keys(PAGES);
const variants = opts.variants.split(',');
for (const n of pages) if (!PAGES[n]) throw new Error(`Unknown page "${n}". Pages: ${Object.keys(PAGES).join(', ')}`);
for (const n of variants) if (!VARIANTS[n]) throw new Error(`Unknown variant "${n}". Variants: ${Object.keys(VARIANTS).join(', ')}`);

mkdirSync(opts.out, { recursive: true });
const browser = await launch();
let failed = false;
try {
  for (const name of pages) {
    for (const variant of variants) {
      if (variant === 'phone' && PAGES[name].notOnPhone) { console.log(`${name}: not on a phone, ${PAGES[name].notOnPhone}`); continue; }
      const { file, problems } = await shoot(browser, name, PAGES[name], variant);
      console.log(path.relative(process.cwd(), file));
      for (const p of problems) console.log(`  ${p}`);
      if (problems.some((p) => p.startsWith('EXC'))) failed = true;
    }
  }
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
