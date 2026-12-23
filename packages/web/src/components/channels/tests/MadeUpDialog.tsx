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
import type { IdentifyingField } from '../../../lib/identifying-fields.js';

interface MadeUpDialogProps {
  readonly open: boolean;
  readonly fields: readonly IdentifyingField[];
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

/** The audit log records who confirmed it (D-604). */
export function MadeUpDialog({ open, fields, onConfirm, onCancel }: MadeUpDialogProps): ReactNode {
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
      </DialogContent>
      <DialogActions>
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="contained" onClick={onConfirm}>It is made up, save</Button>
      </DialogActions>
    </Dialog>
  );
}
