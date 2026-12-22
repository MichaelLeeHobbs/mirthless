import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';

export function MessageList({ messages }: { readonly messages: readonly string[] }): ReactNode {
  return (
    <Box component="ul" sx={{ m: 0, pl: 3 }}>
      {messages.map((message, i) => (
        <Typography component="li" variant="body2" key={i} sx={{ wordBreak: 'break-word' }}>{message}</Typography>
      ))}
    </Box>
  );
}
