import type { ReactNode } from 'react';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import { MessageList } from '../common/MessageList.js';

interface ReprocessProblemsDialogProps {
  readonly problems: readonly string[];
  readonly onClose: () => void;
}

export function ReprocessProblemsDialog({ problems, onClose }: ReprocessProblemsDialogProps): ReactNode {
  return (
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth aria-labelledby="reprocess-problems-title">
      <DialogTitle id="reprocess-problems-title">Not every message was reprocessed</DialogTitle>
      <DialogContent dividers><MessageList messages={problems} /></DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
    </Dialog>
  );
}
