import type { ReactNode } from 'react';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import AutoAwesomeIcon from '@mui/icons-material/AutoAwesome';
import { useGenerateMessages } from '../../hooks/use-message-generator.js';

export function GenerateAdtButton({ onGenerated }: { readonly onGenerated: (message: string) => void }): ReactNode {
  const generate = useGenerateMessages();
  return (
    <Button
      size="small"
      startIcon={generate.isPending ? <CircularProgress size={14} /> : <AutoAwesomeIcon fontSize="small" />}
      disabled={generate.isPending}
      onClick={() => {
        generate.mutate({ messageType: 'ADT_A01', count: 1 }, { onSuccess: (data) => { onGenerated(data.messages[0] ?? ''); } });
      }}
    >
      Generate fake ADT
    </Button>
  );
}
