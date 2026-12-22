import type { ReactNode } from 'react';
import TextField from '@mui/material/TextField';

interface GroupFieldsProps {
  readonly name: string;
  readonly onNameChange: (name: string) => void;
  /** Why the name cannot be changed. */
  readonly nameLocked?: string | undefined;
  readonly description: string;
  readonly onDescriptionChange: (description: string) => void;
}

export function GroupFields({ name, onNameChange, nameLocked, description, onDescriptionChange }: GroupFieldsProps): ReactNode {
  return (
    <>
      <TextField
        autoFocus={nameLocked === undefined}
        fullWidth
        label="Name"
        value={name}
        onChange={(e) => { onNameChange(e.target.value); }}
        disabled={nameLocked !== undefined}
        helperText={nameLocked}
        slotProps={{ htmlInput: { maxLength: 255 } }}
        sx={{ mt: 1 }}
      />
      <TextField
        autoFocus={nameLocked !== undefined}
        fullWidth
        label="Description"
        value={description}
        onChange={(e) => { onDescriptionChange(e.target.value); }}
        multiline
        minRows={2}
        maxRows={4}
        slotProps={{ htmlInput: { maxLength: 1000 } }}
        sx={{ mt: 2 }}
      />
    </>
  );
}
