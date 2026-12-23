import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import { FONT_FAMILY_MONO } from '../../styles/tokens.js';

/** A titled part of what a test run shows. */
export function ResultSection({ title, children }: { readonly title: string; readonly children: ReactNode }): ReactNode {
  return (
    <Box sx={{ mt: 1.5 }}>
      <Typography variant="caption" sx={{ fontWeight: 600, color: 'text.secondary', textTransform: 'uppercase', letterSpacing: 0.4 }}>
        {title}
      </Typography>
      {children}
    </Box>
  );
}

export function ResultLines({ lines }: { readonly lines: readonly string[] }): ReactNode {
  return (
    <Box component="ul" sx={{ m: 0, mt: 0.5, p: 0, listStyle: 'none', fontFamily: FONT_FAMILY_MONO, fontSize: 12.5, overflowWrap: 'anywhere' }}>
      {lines.map((line, i) => <li key={`${String(i)}-${line}`}>{line}</li>)}
    </Box>
  );
}
