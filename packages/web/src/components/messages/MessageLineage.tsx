import { Fragment, type ReactNode } from 'react';
import Link from '@mui/material/Link';
import Typography from '@mui/material/Typography';
import type { MessageLineage as Lineage } from '../../hooks/use-messages.js';

interface Props {
  readonly lineage: Lineage;
  readonly onOpen: (messageId: number) => void;
}

function Numbered({ messageId, onOpen }: { readonly messageId: number; readonly onOpen: Props['onOpen'] }): ReactNode {
  return (
    <Link component="button" type="button" variant="body2" sx={{ verticalAlign: 'baseline' }} onClick={() => { onOpen(messageId); }}>
      #{String(messageId)}
    </Link>
  );
}

/** Which messages were made by reprocessing, from what and into what. Nothing for a message that has no part in it. */
export function MessageLineage({ lineage: { original, later, moreLater }, onOpen }: Props): ReactNode {
  if (original === null && later.length === 0) return null;
  return (
    <Typography variant="body2" component="div" sx={{ color: 'text.secondary', mb: 1 }}>
      {original && <div>Reprocessed from {original.stored ? <Numbered messageId={original.messageId} onOpen={onOpen} /> : `#${String(original.messageId)}, which is deleted`}</div>}
      {later.length > 0 && (
        <div>
          {original ? 'The same message was reprocessed again as ' : 'Reprocessed as '}
          {later.map((id, at) => <Fragment key={id}>{at > 0 && ', '}<Numbered messageId={id} onOpen={onOpen} /></Fragment>)}
          {moreLater && ' and more'}
        </div>
      )}
    </Typography>
  );
}
