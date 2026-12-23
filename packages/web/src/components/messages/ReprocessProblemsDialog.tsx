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
    <Dialog open onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle>Messages to check</DialogTitle>
      <DialogContent dividers><MessageList messages={problems} /></DialogContent>
      <DialogActions><Button onClick={onClose}>Close</Button></DialogActions>
    </Dialog>
  );
}
