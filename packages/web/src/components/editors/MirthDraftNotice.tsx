import { type ReactNode, useState } from 'react';
import { acceptMirthDraft, isOpenMirthDraft, notConvertedCount, readMirthDraft, type MirthDraft } from '@galvanigraph/core-models';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Typography from '@mui/material/Typography';
import { plural } from '../../lib/format.js';
import { MessageList } from '../common/MessageList.js';
import { CodeDiffEditor } from './CodeDiffEditor.js';

function noticeText(isOpen: boolean, left: number): string {
  if (left > 0) return `Converted from Mirth, except ${plural(left, 'piece')} marked notConverted. The channel can't run until you have written ${left === 1 ? 'it' : 'them'}${isOpen ? ' and accepted the script' : ''}.`;
  return isOpen ? "Converted from Mirth. The channel can't run until someone has checked this script and accepted it." : 'Converted from Mirth and accepted.';
}

interface MirthDraftDialogProps {
  readonly draft: MirthDraft;
  readonly label: string;
  /** How many pieces are left to write. */
  readonly left: number;
  readonly onClose: () => void;
  /** Absent when there is nothing to accept. */
  readonly onAccept?: (() => void) | undefined;
}

function MirthDraftDialog({ draft, label, left, onClose, onAccept }: MirthDraftDialogProps): ReactNode {
  return (
    <Dialog open onClose={onClose} maxWidth="xl" fullWidth aria-labelledby="mirth-draft-title">
      <DialogTitle id="mirth-draft-title">{label}: converted from Mirth</DialogTitle>
      <DialogContent>
        {draft.notes.length > 0 ? (
          <Alert severity="info" sx={{ mb: 2 }}>
            <Typography variant="body2" sx={{ fontWeight: 600 }}>What differs from Mirth</Typography>
            <MessageList messages={draft.notes} />
          </Alert>
        ) : null}
        <CodeDiffEditor
          label={`${label} compared with Mirth's`}
          originalLabel="In Mirth"
          modifiedLabel="Converted"
          original={draft.original}
          modified={draft.script}
          language="javascript"
          height="52vh"
        />
        {onAccept ? (
          <Typography variant="body2" sx={{ color: 'text.secondary', mt: 1.5 }}>
            {left > 0
              ? `Close this and write the ${plural(left, 'piece')} marked notConverted. Then you can accept the script.`
              : 'Accepting takes effect when you save the channel, and is recorded with your name.'}
          </Typography>
        ) : null}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
        {onAccept ? <Button variant="contained" disabled={left > 0} onClick={onAccept}>Accept</Button> : null}
      </DialogActions>
    </Dialog>
  );
}

interface MirthDraftNoticeProps {
  readonly script: string;
  readonly label: string;
  readonly readOnly: boolean;
  readonly onChange: (script: string) => void;
}

/** What is left to do with a script that an import made from Mirth's (D-532); nothing for any other script. */
export function MirthDraftNotice({ script, label, readOnly, onChange }: MirthDraftNoticeProps): ReactNode {
  const [comparing, setComparing] = useState(false);
  const draft = readMirthDraft(script);
  const isOpen = isOpenMirthDraft(script);
  const left = notConvertedCount(script);
  if (draft === null && !isOpen && left === 0) return null;
  const accept = (): void => { onChange(acceptMirthDraft(script)); setComparing(false); };
  const isDone = !isOpen && left === 0;

  return (
    <>
      <Alert
        severity={isDone ? 'info' : 'warning'}
        sx={{ mb: 1 }}
        action={draft ? (
          <Button color="inherit" size="small" onClick={() => { setComparing(true); }}>{isOpen && !readOnly ? 'Review' : 'Compare'}</Button>
        ) : isOpen && left === 0 && !readOnly ? (
          <Button color="inherit" size="small" onClick={accept}>Accept</Button>
        ) : undefined}
      >
        {noticeText(isOpen, left)}
      </Alert>
      {draft && comparing ? (
        <MirthDraftDialog draft={draft} label={label} left={left} onClose={() => { setComparing(false); }} onAccept={isOpen && !readOnly ? accept : undefined} />
      ) : null}
    </>
  );
}
