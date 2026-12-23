import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableRow from '@mui/material/TableRow';
import Typography from '@mui/material/Typography';
import { identifyingFields, isReadable } from '../../../lib/identifying-fields.js';

interface MadeUpDialogProps {
  readonly open: boolean;
  /** The message of the case. */
  readonly input: string;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

function notLookedAt(isRead: boolean, found: number): string {
  if (!isRead) return 'The message could not be read as HL7 v2, so nothing here was looked through. Check it yourself, with';
  return `${found === 0 ? 'No field of the message that names a patient or relative has a value. ' : ''}Nothing else was looked through. Check the rest yourself: notes, results and Z segments,`;
}

/** The audit log records who confirmed it (D-604). */
export function MadeUpDialog({ open, input, onConfirm, onCancel }: MadeUpDialogProps): ReactNode {
  const fields = identifyingFields(input);
  return (
    <Dialog open={open} onClose={onCancel} maxWidth="sm" fullWidth>
      <DialogTitle>Is this test case made up?</DialogTitle>
      <DialogContent>
        <Typography>Everyone who can read this channel can read its test cases, and they go into its exports. Save no data of a real patient, and no real password.</Typography>
        {fields.length > 0 ? (
          <>
            <Typography sx={{ mt: 2 }}>These fields of the message can name a person:</Typography>
            <Box sx={{ maxHeight: 320, overflow: 'auto', mt: 1 }}>
              <Table size="small" aria-label="Fields that can name a person">
                <TableBody>
                  {fields.map(({ path, name, value }, i) => (
                    <TableRow key={`${String(i)}-${path}`}>
                      <TableCell sx={{ whiteSpace: 'nowrap' }}>{path}</TableCell>
                      <TableCell>{name}</TableCell>
                      <TableCell sx={{ overflowWrap: 'anywhere' }}>{value}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Box>
          </>
        ) : null}
        <Typography variant="body2" sx={{ mt: 2, color: 'text.secondary' }}>
          {notLookedAt(isReadable(input), fields.length)} the answers, the map values, the calls and what has to come out.
        </Typography>
      </DialogContent>
      <DialogActions>
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="contained" onClick={onConfirm}>It is made up, save</Button>
      </DialogActions>
    </Dialog>
  );
}
