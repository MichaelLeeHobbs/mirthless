import { useMemo, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import { useAllChannelStatistics } from '../../hooks/use-statistics.js';

interface Tile {
  readonly label: string;
  /** Undefined until the statistics are read. */
  readonly value: number | undefined;
  readonly color?: 'error.main' | 'warning.main';
}

export function TrafficSummary(): ReactNode {
  const { data } = useAllChannelStatistics();

  const tiles = useMemo((): readonly Tile[] => {
    const total = (count: 'received' | 'sent' | 'errored' | 'queued'): number | undefined => data?.reduce((sum, s) => sum + s[count], 0);
    return [
      { label: 'Received', value: total('received') },
      { label: 'Sent', value: total('sent') },
      { label: 'Errored', value: total('errored'), color: 'error.main' },
      { label: 'Queued', value: total('queued'), color: 'warning.main' },
    ];
  }, [data]);

  return (
    <Box sx={{ display: 'flex', gap: 2, mb: 3, flexWrap: 'wrap' }}>
      {tiles.map((t) => (
        <Paper key={t.label} sx={{ px: 2.5, py: 1.5, flex: '1 1 140px', minWidth: 130 }}>
          <Typography
            variant="caption"
            sx={{
              color: 'text.secondary',
              textTransform: 'uppercase',
              letterSpacing: 0.5
            }}>
            {t.label}
          </Typography>
          <Typography variant="h5" sx={{ fontWeight: 700, color: t.value ? t.color : undefined }}>
            {t.value?.toLocaleString() ?? '—'}
          </Typography>
        </Paper>
      ))}
    </Box>
  );
}
