import { type ReactNode, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { SCRIPT_TEST_KINDS, ScriptLanguageCode, ScriptSurface } from '@galvanigraph/core-models';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Tooltip from '@mui/material/Tooltip';
import FormatAlignLeftIcon from '@mui/icons-material/FormatAlignLeft';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import Editor from '@monaco-editor/react';
import { applyScriptSurface, monaco } from './monaco.js';
import { useScriptMessage, useScriptTestSample } from './script-context.js';
import { useCodeTemplates } from '../../hooks/use-code-templates.js';
import { usePermissions } from '../../hooks/use-permissions.js';
import { EditorFrame } from './EditorFrame.js';
import { BASE_EDITOR_OPTIONS } from './editor-options.js';
import {
  isExternalReplace, settledProblems, useCursor, useEditorTheme, useExternalValue, useProblems, useSuggestRoom,
} from './editor-hooks.js';
import { useScriptBodyTypeMarkers } from './script-body-check.js';
import { appliedSurfaceKey, onSurfaceApplied, surfaceLibs } from './surface-state.js';
import { EditorToolbarButton } from './EditorToolbarButton.js';
import { MirthDraftNotice } from './MirthDraftNotice.js';
import { ProblemStatus } from './ProblemStatus.js';
import { ScriptTestPanel } from './ScriptTestPanel.js';
import { useScriptTestRun, type ScriptTestRunRequest } from '../../hooks/use-script-test-run.js';
import { ScriptReferenceButton } from './ScriptReferenceButton.js';
import { ShortcutsButton } from './ShortcutsButton.js';

const LANGUAGE_NAME: Readonly<Record<ScriptLanguageCode, string>> = {
  JAVASCRIPT: 'JavaScript',
  TYPESCRIPT: 'TypeScript',
};

/** Pixels for `height="auto"`: about five lines at least, then it scrolls. */
export const AUTO_HEIGHT = { min: 116, max: 480 } as const;

export function autoHeight(contentHeight: number, suggestRoomPx = 0): number {
  return Math.min(AUTO_HEIGHT.max, Math.max(AUTO_HEIGHT.min, Math.ceil(contentHeight + suggestRoomPx)));
}

const MONACO_LANGUAGE: Readonly<Record<ScriptLanguageCode, string>> = {
  JAVASCRIPT: 'javascript',
  TYPESCRIPT: 'typescript',
};

export interface ScriptEditorProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** A CSS length or px; "auto" fits the script within AUTO_HEIGHT. */
  readonly height?: string | number;
  readonly label?: string;
  /** Off when the host already titles the editor. */
  readonly showLabel?: boolean;
  readonly language?: ScriptLanguageCode;
  readonly showLanguageToggle?: boolean;
  readonly onLanguageChange?: (language: ScriptLanguageCode) => void;
  readonly readOnly?: boolean;
  /** Set `message: false` for scripts that run without a message (deploy, undeploy); otherwise msg is typed from the channel's data types. */
  readonly surface?: Omit<ScriptSurface, 'dataType' | 'outboundDataType'>;
  /** Turns on the Run button inside a channel: filter (accepted or filtered), transformer (the changed message) or script. */
  readonly testKind?: ScriptTestKind;
  /** Names the enabled earlier transformer steps declare: the engine runs a transformer's steps as one body. */
  readonly earlierNames?: readonly string[] | undefined;
}

type ScriptTestKind = (typeof SCRIPT_TEST_KINDS)[number];

export function ScriptEditor({
  value,
  onChange,
  height = '300px',
  label = 'Script',
  showLabel = true,
  language: languageProp,
  showLanguageToggle = false,
  onLanguageChange,
  readOnly = false,
  surface: surfaceProp,
  testKind,
  earlierNames,
}: ScriptEditorProps): ReactNode {
  const theme = useEditorTheme();
  const { msg, template } = useScriptMessage(surfaceProp?.templateContext);
  const dataType = surfaceProp?.message === false ? undefined : msg?.dataType;
  const outboundDataType = template?.dataType;
  const { has } = usePermissions();
  const mayReadTemplates = has('code_templates:read');
  const {
    data: templates, error: templatesError, isLoading: templatesLoading, refetch: refetchTemplates,
  } = useCodeTemplates(undefined, mayReadTemplates);
  const surface = useMemo((): ScriptSurface => ({
    dataType,
    outboundDataType,
    message: surfaceProp?.message,
    destinationSet: surfaceProp?.destinationSet,
    connectorMessage: surfaceProp?.connectorMessage,
    templateContext: surfaceProp?.templateContext,
  }), [dataType, outboundDataType, surfaceProp?.message, surfaceProp?.destinationSet, surfaceProp?.connectorMessage, surfaceProp?.templateContext]);
  const [internalLang, setInternalLang] = useState<ScriptLanguageCode>('TYPESCRIPT');
  const language = languageProp ?? internalLang;
  const [editor, setEditor] = useState<monaco.editor.IStandaloneCodeEditor | null>(null);
  const [expanded, setExpanded] = useState(false);
  const problems = useProblems(editor);
  const cursor = useCursor(editor);
  useExternalValue(editor, value);
  const [contentHeight, setContentHeight] = useState<number>(AUTO_HEIGHT.min);
  // Room the open completion list needs; above zero also means the user is mid-word.
  const suggestRoomPx = useSuggestRoom(editor);

  useEffect(() => {
    if (!editor || height !== 'auto') return undefined;
    setContentHeight(editor.getContentHeight());
    const sub = editor.onDidContentSizeChange((e) => { setContentHeight(e.contentHeight); });
    return () => { sub.dispose(); };
  }, [editor, height]);

  const testSample = useScriptTestSample();
  const testRun = useScriptTestRun();
  const [testOpen, setTestOpen] = useState(false);
  const testable = testKind !== undefined && testSample !== undefined && !readOnly;
  const canTest = testable && testSample.mayRun;
  const runTest = (): void => {
    if (!canTest) return;
    setTestOpen(true);
    testRun.mutate({
      script: value,
      kind: testKind,
      sample: testSample.sample,
      dataType: surface.dataType as ScriptTestRunRequest['dataType'],
      templateContext: surface.templateContext as ScriptTestRunRequest['templateContext'],
      destinationSet: surface.destinationSet === true,
      ...(surface.destinationSet === true ? { destinations: testSample.destinations } : {}),
      channelId: testSample.channelId,
      dataTypeProperties: msg?.properties,
      ...(template === undefined ? {} : { outboundTemplate: template as NonNullable<ScriptTestRunRequest['outboundTemplate']> }),
    });
  };
  // Ctrl+Enter in the editor runs the latest script, so the action reads it through a ref.
  const runRef = useRef(runTest);
  runRef.current = runTest;
  useEffect(() => {
    if (!editor || !canTest) return undefined;
    const action = editor.addAction({
      id: 'galvanigraph.runScriptTest',
      label: 'Run against the sample message',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
      run: () => { runRef.current(); },
    });
    return () => { action.dispose(); };
  }, [editor, canTest]);

  // The type service holds one set of globals. This surface applies when the editor takes focus, or changes while it or no
  // editor has focus; applying on every change took the surface from the step being typed in (#228).
  const earlierKey = (earlierNames ?? []).join(',');
  const libs = useMemo(
    () => surfaceLibs(surface, templates ?? [], earlierKey === '' ? [] : earlierKey.split(',')),
    [surface, templates, earlierKey],
  );
  const stale = useSyncExternalStore(onSurfaceApplied, () => appliedSurfaceKey() !== libs.key);
  const typeChecked = language === 'TYPESCRIPT' && !stale;
  const templatesMissing = surface.templateContext !== undefined && templates === undefined;
  useScriptBodyTypeMarkers(editor, typeChecked, templatesMissing);
  useEffect(() => {
    if (!editor) return undefined;
    const apply = (): void => { applyScriptSurface(libs); };
    if (editor.hasTextFocus() || !monaco.editor.getEditors().some((e) => e.hasTextFocus())) apply();
    const focus = editor.onDidFocusEditorText(apply);
    return () => { focus.dispose(); };
  }, [editor, libs]);

  // Read-only: the status line names the language; a disabled switch only looked editable.
  const start = showLanguageToggle && !readOnly ? (
    <ToggleButtonGroup
      value={language}
      exclusive
      size="small"
      aria-label="Script language"
      onChange={(_e, val: ScriptLanguageCode | null) => {
        if (val) { setInternalLang(val); onLanguageChange?.(val); }
      }}
      sx={{
        '& .MuiToggleButton-root': {
          px: 1.25, py: 0.25, fontSize: '0.75rem', textTransform: 'none', fontWeight: 500, color: 'text.secondary',
        },
        '& .MuiToggleButton-root.Mui-selected': { color: 'primary.main', bgcolor: 'action.selected', fontWeight: 700 },
      }}
    >
      <ToggleButton value="JAVASCRIPT" aria-label="JavaScript">JavaScript</ToggleButton>
      <ToggleButton value="TYPESCRIPT" aria-label="TypeScript">TypeScript</ToggleButton>
    </ToggleButtonGroup>
  ) : null;

  const showsTemplates = surface.templateContext !== undefined && mayReadTemplates;
  const end = (
    <>
      {readOnly ? <Chip size="small" variant="outlined" label="Read only" /> : null}
      {testable ? (
        <EditorToolbarButton
          icon={<PlayArrowIcon fontSize="small" />}
          label={testOpen ? 'Run' : 'Test'}
          ariaLabel={testOpen ? 'Run again' : 'Test run'}
          tooltip={testSample.refusal === '' ? 'Run against a sample message (Ctrl+Enter)' : testSample.refusal}
          disabled={!canTest}
          onClick={() => { if (testOpen) runTest(); else setTestOpen(true); }}
        />
      ) : null}
      {!readOnly ? (
        <ScriptReferenceButton
          editor={editor}
          surface={surface}
          templates={templates ?? []}
          templatesError={showsTemplates ? templatesError : null}
          templatesLoading={showsTemplates && templatesLoading}
          onRetryTemplates={() => { void refetchTemplates(); }}
        />
      ) : null}
      <ShortcutsButton />
      {!readOnly ? (
        <EditorToolbarButton
          icon={<FormatAlignLeftIcon fontSize="small" />}
          label="Format"
          ariaLabel="Format document"
          tooltip="Format document (Shift+Alt+F)"
          disabled={!editor}
          onClick={() => { void editor?.getAction('editor.action.formatDocument')?.run(); }}
        />
      ) : null}
    </>
  );

  return (
    <>
    <MirthDraftNotice script={value} label={label} readOnly={readOnly} onChange={onChange} />
    <EditorFrame
      label={label}
      showLabel={showLabel}
      start={start}
      end={end}
      height={height === 'auto' ? `${String(autoHeight(contentHeight, suggestRoomPx))}px` : height}
      expanded={expanded}
      onExpandedChange={setExpanded}
      footer={canTest && testOpen ? (
        <ScriptTestPanel
          dataType={surface.dataType}
          sample={testSample.sample}
          onSampleChange={testSample.setSample}
          onRun={runTest}
          running={testRun.isPending}
          result={testRun.data}
          requestError={testRun.error?.message}
        />
      ) : undefined}
      status={
        <>
          <ProblemStatus editor={editor} problems={settledProblems(problems, cursor, suggestRoomPx > 0)} />
          {stale && language === 'TYPESCRIPT' ? (
            <Tooltip title="The type checker follows the editor you are in. Click in this one to check its types.">
              <Box component="span">Types are checked when you click in</Box>
            </Tooltip>
          ) : null}
          {typeChecked && templatesMissing && !templatesLoading ? (
            <Tooltip title={`${mayReadTemplates ? 'The code templates could not be read' : 'Reading the code templates requires code_templates:read permission'}, so a name nothing here declares is not marked. The deploy checks it.`}>
              <Box component="span">Checked without templates</Box>
            </Tooltip>
          ) : null}
          <Box sx={{ flexGrow: 1 }} />
          <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>Ln {cursor.line}, Col {cursor.column}</Box>
          <Tooltip title={language === 'TYPESCRIPT'
            ? 'Saved with the script. Type errors can be saved, but the channel will not deploy until they are fixed.'
            : 'Saved with the script. JavaScript is checked for syntax only.'}
          >
            <Box component="span" sx={{ fontWeight: 600, color: 'text.primary' }}>
              {LANGUAGE_NAME[language]}
              <Box component="span" sx={{ display: { xs: 'none', md: 'inline' }, fontWeight: 400, color: 'text.secondary' }}>
                {language === 'TYPESCRIPT' ? ' · type-checked before deploy' : ' · syntax only'}
              </Box>
            </Box>
          </Tooltip>
        </>
      }
    >
      <Editor
        height="100%"
        language={MONACO_LANGUAGE[language]}
        theme={theme}
        defaultValue={value}
        // Monaco gives a document with no line break the line end of the browser's system: \r\n on Windows (#626).
        onChange={(v) => { if (!isExternalReplace(editor)) onChange((v ?? '').replaceAll('\r\n', '\n')); }}
        onMount={(ed) => { setEditor(ed); }}
        options={{ ...BASE_EDITOR_OPTIONS, readOnly, ariaLabel: label, autoClosingBrackets: 'always', formatOnPaste: true }}
      />
    </EditorFrame>
    </>
  );
}
