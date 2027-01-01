// @ts-check
import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import jsxA11y from 'eslint-plugin-jsx-a11y';

// Helpers with one home (AGENTS.md lists them). Only a non-exported function, or const
// holding a function, matches: the home's exported definition and plain values do not.
const SHARED_HELPERS = [
  { names: 'mapErrorToStatus|errorResponse', home: 'packages/server/src/lib/controller-helpers.ts' },
  { names: 'errorMessage|errorCode', home: 'packages/server/src/lib/controller-helpers.ts (errorResponse(error).message or .code) on the server, packages/web/src/lib/error-message.ts (errorMessage) in web' },
  { names: 'pgCode|uniqueConstraint', home: 'packages/server/src/lib/pg-error.ts' },
  { names: 'storedText|attachmentText|decryptIfEncrypted', home: 'packages/server/src/lib/content-crypto.ts (storedText, D-696)' },
  { names: 'foundOrThrow', home: 'packages/server/src/lib/service-error.ts' },
  { names: 'plural', home: '@galvanigraph/core-util (plural.ts)' },
  { names: 'escapeCsvField', home: '@galvanigraph/core-util (csv.ts)' },
  { names: 'saveFile|saveBlob|downloadText|downloadBlob|triggerDownload', home: 'packages/web/src/lib/download.ts' },
  { names: 'hashToken|matchesTokenHash|hashSecret|hashApiKey', home: 'packages/server/src/lib/token-hash.ts' },
  { names: 'isBlockedIp|isBlockedHost|isBlockedHostname|isBlockedAddress|isReservedHostname|isReservedAddress', home: 'packages/engine/src/sandbox/ssrf.ts' },
  { names: 'isPlainObject|isRecord', home: '@galvanigraph/core-util (validation.ts)' },
  { names: 'errorInfo', home: '@galvanigraph/core-util (error-info.ts)' },
  { names: 'useSettled', home: 'packages/web/src/hooks/use-settled.ts' },
  { names: 'formatBytes', home: 'packages/web/src/lib/system-health.ts' },
  { names: 'expiryDays|expiryColor|expiryLabel', home: 'packages/web/src/lib/certificate-expiry.ts' },
  { names: 'getStr|getNum|getBool|getTls|getTlsStr|getTlsBool|propertyUpdaters', home: 'packages/web/src/components/channels/common/connector-properties.ts' },
  { names: 'compileScript|compileErrorMessages|extractEsbuildErrors', home: 'packages/engine/src/sandbox/script-compiler.ts' },
  { names: 'scriptReturnText|scriptText|responseText', home: '@galvanigraph/engine (sandbox/sandbox-value.ts)' },
  { names: 'wrapScriptBody|scriptBodyPosition', home: '@galvanigraph/core-models (scripting/script-check.ts, D-297)' },
  { names: 'toPoolConfig', home: 'packages/connectors/src/database/connection-pool.ts' },
  { names: 'dispatchQuarantined', home: 'packages/connectors/src/quarantine-ledger.ts' },
  { names: 'connectFresh|closeQuietly', home: 'packages/connectors/src/client-lifecycle.ts' },
  { names: 'unescapeControlChars|readEscapes|unescapeMirth', home: '@galvanigraph/core-util (delimited.ts)' },
  { names: 'fillPlaceholders|placeholderText|placeholderNames|recordLookup|hasPlaceholderText', home: '@galvanigraph/core-util (placeholders.ts, D-275)' },
  { names: 'formatTimestampWith', home: 'packages/web/src/lib/format.ts (D-278)' },
  { names: 'toDateTimeLocal|fromDateTimeLocal|sentDateTimeLocal|toLocalInput', home: 'packages/web/src/lib/datetime-local.ts' },
  { names: 'isSecretSetting|isSecretSettingType|isSecret', home: '@galvanigraph/core-util (secret-setting.ts)' },
  { names: 'containsPattern|likePattern', home: 'packages/server/src/lib/like.ts' },
  { names: 'emitSuccessEvent|emitCollectionEvent|emitDataSourceEvent', home: 'packages/server/src/lib/event-emitter.ts' },
  { names: 'buildEventWhereConditions|buildExportWhereConditions', home: 'packages/server/src/services/event.service.ts' },
  { names: 'groupNamer', home: 'packages/web/src/lib/channel-access.ts' },
  { names: 'definedSearchParams|messageFilterParts', home: 'packages/web/src/lib/search-params.ts and message-filter-query.ts' },
  { names: 'createNodemailerTransport|buildNodemailerOptions', home: '@galvanigraph/connectors (smtp/smtp-dispatcher.ts)' },
  { names: 'parseHeaderLines|parseHeaders|headersFromText', home: '@galvanigraph/core-models (http-connector.schema.ts)' },
  { names: 'redirectMessage', home: 'packages/connectors/src/redirect.ts' },
  { names: 'regexError|firstInvalidRegex', home: '@galvanigraph/core-models (regex-error.ts)' },
  { names: 'createThrottle|throttle', home: '@galvanigraph/core-util (throttle.ts, D-306)' },
  { names: 'createSlots|withSlot|withHashSlot', home: '@galvanigraph/core-util (slots.ts)' },
  { names: 'decodeWindows1252|windows1252Decoder|singleByteDecoder|decodeAscii', home: '@galvanigraph/core-util (single-byte.ts, D-351, D-484)' },
  { names: 'settleWithin', home: '@galvanigraph/core-util (settle-within.ts)' },
  { names: 'xmlDecoder|escapeXml|escapeXmlText|escapeXmlAttribute|decodeXml', home: '@galvanigraph/core-util (xml-references.ts, D-570)' },
  { names: 'trimEndOf', home: '@galvanigraph/core-util (trim-end-of.ts)' },
  { names: 'routeTemplate|routeLabel', home: 'packages/server/src/lib/route-template.ts' },
  { names: 'closeServer|waitForBlocked', home: 'packages/server/test/integration/_setup.ts' },
];
// A run of the same test in another checkout holds a fixed port at the same time (#376).
const FIXED_PORT = 'Listen on port 0 and read the port back, or take one from freePort (packages/connectors/src/__fixtures__/free-port.ts).';
const fixedPortSelectors = [
  { selector: 'VariableDeclarator[id.name=/(^|_)PORT(_|$)|^port$|[a-z]Port$/]:not([id.name=/^(MAX|MIN|INVALID|DEFAULT)_/]) > Literal[raw=/^[1-9][0-9_]*$/]', message: FIXED_PORT },
  { selector: 'CallExpression[callee.property.name="listen"] > Literal[raw=/^[1-9][0-9_]*$/]', message: FIXED_PORT },
  { selector: 'CallExpression[callee.property.name="listen"] > ObjectExpression > Property[key.name="port"] > Literal[raw=/^[1-9][0-9_]*$/]', message: FIXED_PORT },
  { selector: 'CallExpression[callee.name=/^(mllpSource|mllpDestination|sendMllp)$/] > Literal[raw=/^[1-9][0-9_]*$/]:first-child', message: FIXED_PORT },
  { selector: ':matches(FunctionDeclaration, VariableDeclarator[init.type=/FunctionExpression$/])[id.name=/^(freePort|closedPort|getFreePort)$/]', message: FIXED_PORT },
];
// D-540, #782, #786: a step waits for a CPU, so one second measures the machine.
const waitLimitSelectors = [
  { selector: 'CallExpression[callee.object.name="vi"][callee.property.name=/^wait(For|Until)$/][arguments.length=1]', message: 'vi.waitFor gives up after one second, which a busy machine takes for one step. Pass a limit: UNIT_WAIT from packages/test-limits.ts in a unit test, WAIT in an integration suite.' },
  { selector: 'CallExpression[callee.object.name="vi"][callee.property.name=/^wait(For|Until)$/] > ObjectExpression:not(:has(> Property[key.name="timeout"], > SpreadElement))', message: 'vi.waitFor gives up after one second, which a busy machine takes for one step. Give these options a timeout too.' },
];
// Testing Library's own waits have their limit from packages/web/test/setup.ts.
const COMPONENT_WAIT = 'packages/web/test/setup.ts gives every waitFor and findBy its limit. Leave the options out; a test about how soon something happens disables this rule and says so.';
const componentWaitSelectors = [
  { selector: 'CallExpression[callee.name=/^(waitFor|waitForElementToBeRemoved)$/][arguments.length=2]', message: COMPONENT_WAIT },
  { selector: 'CallExpression:matches([callee.name=/^find(All)?By/][arguments.length=4], [callee.property.name=/^find(All)?By/][arguments.length=3])', message: COMPONENT_WAIT },
];
// A connector's files stay inside FILE_CONNECTOR_ROOTS (D-564).
const localWriteSelectors = [
  { selector: 'CallExpression[callee.object.name="fs"][callee.property.name=/^(writeFile|appendFile|copyFile|cp|createWriteStream|truncate)(Sync)?$/]', message: 'Write a local file with writeWithinRoots or openWithinRoots (packages/connectors/src/file/file-write.ts), which check the file that was opened.' },
  { selector: 'CallExpression[callee.object.name="fs"][callee.property.name="open"] > Literal[value=/^[wa]\\+?$/]', message: 'Open a local file to write with openWithinRoots (packages/connectors/src/file/file-write.ts), which checks the file that was opened.' },
];
// A permission check goes through holdsPermission or can (@galvanigraph/core-models
// authz, D-310), so the move to scoped grants changes one place, not every caller.
const permissionCheckSelectors = [
  { selector: 'CallExpression[callee.property.name=/^(includes|indexOf|has)$/][callee.object.name="permissions"]', message: 'Check a permission with holdsPermission or can from @galvanigraph/core-models (authz).' },
  { selector: 'CallExpression[callee.property.name=/^(includes|indexOf)$/][callee.object.property.name="permissions"]', message: 'Check a permission with holdsPermission or can from @galvanigraph/core-models (authz).' },
];
// Postgres returns a UUID in lower case and the server compares ids as text, so an id kept as typed misses checks (D-349).
const idSchemaSelectors = [
  { selector: 'CallExpression[callee.property.name=/^(uuid|uuidv[0-9]+|guid)$/]', message: 'Read an id with idSchema from @galvanigraph/core-models (schemas/id.schema.ts), which lowercases it.' },
];
// The message of a failed statement leaves the statement out, and errorInfo logs it (D-462).
const wholeErrorSelectors = [
  {
    selector: 'CallExpression[callee.property.name=/^(error|fatal)$/] > ObjectExpression > Property[key.name="errMsg"] MemberExpression[property.name="message"]',
    message: 'Log ...errorInfo(error) from @galvanigraph/core-util: the message alone leaves out the database statement that failed.',
  },
];
const trimEndSelectors = [
  {
    selector: 'CallExpression[callee.property.name=/^replace(All)?$/] > Literal[regex.pattern=/^(\\\\.|\\[[^\\]]+\\]|[^\\\\[])[+*]\\$$/]',
    message: 'This pattern takes time that grows with the square of a run: use trimEndOf from @galvanigraph/core-util, or trimEnd() for white space.',
  },
];
const sharedHelperSelectors = [...waitLimitSelectors, ...permissionCheckSelectors, ...trimEndSelectors, ...idSchemaSelectors, ...SHARED_HELPERS.flatMap(({ names, home }) => [
  { selector: `:not(ExportNamedDeclaration) > FunctionDeclaration[id.name=/^(${names})$/]`, message: `Import this from ${home} instead of copying it.` },
  { selector: `:not(ExportNamedDeclaration) > VariableDeclaration > VariableDeclarator[id.name=/^(${names})$/][init.type=/^(ArrowFunctionExpression|FunctionExpression)$/]`, message: `Import this from ${home} instead of copying it.` },
])];

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // .d.ts files use `declare var` for globalThis augmentation, where `no-var` is a false positive.
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', '**/*.d.ts'],
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-namespace': 'off',
      'no-console': 'warn',
      'no-restricted-syntax': ['error', ...sharedHelperSelectors],
    },
  },
  {
    files: ['packages/connectors/src/**/*.ts'],
    ignores: ['**/__tests__/**', '**/__fixtures__/**'],
    rules: { 'no-restricted-syntax': ['error', ...sharedHelperSelectors, ...localWriteSelectors] },
  },
  {
    files: ['packages/connectors/src/**/__tests__/**/*.ts'],
    rules: { 'no-restricted-syntax': ['error', ...sharedHelperSelectors, ...fixedPortSelectors] },
  },
  {
    files: ['packages/web/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: ['packages/web/**/*.test.{ts,tsx}', 'packages/web/**/__tests__/**'],
    rules: { 'no-restricted-syntax': ['error', ...sharedHelperSelectors, ...componentWaitSelectors] },
  },
  // Visual language guards (docs/design/15-visual-language.md); the browser's own popups can't be
  // styled or tested. A later block's no-restricted-syntax replaces an earlier one's, so this one
  // repeats the shared-helper selectors.
  {
    files: ['packages/web/src/**/*.{ts,tsx}'],
    ignores: ['packages/web/src/styles/**', '**/__tests__/**', '**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'Literal[value=/^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/]',
          message: 'No hard-coded colours. Use a theme palette path (e.g. "status.critical", "text.secondary") or add a token in styles/tokens.ts.',
        },
        {
          selector: 'Literal[value=/^(rgb|hsl)a?\\(/]',
          message: 'No hard-coded colours. Use a theme palette path or add a token in styles/tokens.ts.',
        },
        {
          selector: 'Property[key.name="fontFamily"] > Literal',
          message: 'No inline font stacks. Use FONT_FAMILY_MONO from styles/tokens.ts, or the theme typography.',
        },
        {
          // Without the pair, a screen reader (and getByLabel) names the Select by its value, not its label.
          selector: 'JSXOpeningElement[name.name="InputLabel"]:not(:has(JSXAttribute[name.name="id"]))',
          message: 'Give the InputLabel an id and its Select a matching labelId, so the select is named by its label.',
        },
        // Not a visual one, but a block of its own would replace this one's list.
        {
          selector: 'ImportSpecifier[imported.name="useParams"]',
          message: 'Read an id in the address with useAddressId (hooks/use-address-id.ts), which lowercases it (D-368).',
        },
        {
          selector: 'ImportSpecifier[imported.name="useBlocker"]',
          message: 'Ask before unsaved changes are left with useLeaveQuestion (hooks/use-leave-question.ts), which also answers the question once a running save has worked (#665).',
        },
        ...sharedHelperSelectors,
      ],
      'no-restricted-globals': [
        'error',
        { name: 'confirm', message: 'Use ConfirmDialog instead of the browser popup.' },
        { name: 'alert', message: 'Use the notification store or an Alert instead of the browser popup.' },
        { name: 'prompt', message: 'Use a Dialog with a TextField instead of the browser popup.' },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'window', property: 'confirm', message: 'Use ConfirmDialog instead of the browser popup.' },
        { object: 'window', property: 'alert', message: 'Use the notification store or an Alert instead of the browser popup.' },
        { object: 'window', property: 'prompt', message: 'Use a Dialog with a TextField instead of the browser popup.' },
      ],
    },
  },
  // Every code editor goes through components/editors (ScriptEditor, TextEditor,
  // CodeDiffEditor), so they share one frame, theme and bundled Monaco.
  {
    files: ['packages/web/src/**/*.{ts,tsx}'],
    ignores: ['packages/web/src/components/editors/**', '**/__tests__/**', '**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          group: ['@monaco-editor/react', 'monaco-editor', 'monaco-editor/*'],
          allowTypeImports: true,
          message: 'Use ScriptEditor, TextEditor or CodeDiffEditor from components/editors.',
        }],
      }],
    },
  },
  // #182, D-293: `if (await x.isVisible())` answers at once, so a slow page skips the steps and
  // still passes; a fixed sleep is slow when the page is fast and flaky when it is slow.
  {
    files: ['e2e/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'CallExpression[callee.property.name="waitForTimeout"]',
          message: 'No fixed sleeps. Wait on the condition: await expect(locator).toBeVisible(), toHaveText(), page.waitForResponse(), expect.poll().',
        },
        {
          selector: 'CallExpression[callee.property.name=/^is(Visible|Hidden)$/]',
          message: 'isVisible()/isHidden() do not wait. Assert with await expect(locator).toBeVisible() (or toBeHidden(), or a.or(b) for either of two states).',
        },
        ...sharedHelperSelectors,
      ],
    },
  },
  // GrantService is the only writer of roles and assignments (D-310). The rule sees imports only:
  // db.query.roles and a raw db.execute(sql`...`) get past it, so review catches those.
  {
    files: ['packages/server/src/**/*.ts'],
    ignores: [
      'packages/server/src/services/grant.service.ts',
      // Issues keys and writes their principal, role and assignment, recorded as the grant service records them (D-313).
      'packages/server/src/services/api-key.service.ts',
      'packages/server/src/lib/principal.ts',
      // The Drizzle client takes the whole schema to build its query API.
      'packages/server/src/lib/db.ts',
      'packages/server/src/db/**',
      '**/__tests__/**',
    ],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [{
          group: ['**/db/schema/index.js', '**/db/schema/roles.js', '**/db/schema/assignments.js', '**/db/schema/api-keys.js'],
          importNames: ['roles', 'rolePermissions', 'assignments', 'apiKeys'],
          message: 'Read and change roles and assignments through GrantService (services/grant.service.ts).',
        }],
      }],
    },
  },
  {
    files: ['packages/server/src/**/*.ts'],
    rules: { 'no-restricted-syntax': ['error', ...sharedHelperSelectors, ...wholeErrorSelectors] },
  },
  {
    files: ['packages/web/**/*.{ts,tsx}'],
    plugins: { 'jsx-a11y': jsxA11y },
    rules: {
      'jsx-a11y/alt-text': 'warn',
      'jsx-a11y/anchor-is-valid': 'warn',
      'jsx-a11y/click-events-have-key-events': 'warn',
      'jsx-a11y/no-static-element-interactions': 'warn',
    },
  }
);
