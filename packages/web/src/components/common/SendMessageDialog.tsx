import { useState, type ReactNode } from 'react';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import Box from '@mui/material/Box';
import { TextEditor } from '../editors/TextEditor.js';
import { useSendMessage } from '../../hooks/use-deployment.js';
import { changeUnsentMessage, unsentMessage } from '../../lib/unsent-messages.js';

interface SendMessageDialogProps {
  readonly onClose: () => void;
  readonly channelId: string;
  readonly channelName: string;
}

/** Mount it to open it: what it holds is the channel's it was mounted for. */
export function SendMessageDialog({ onClose, channelId, channelName }: SendMessageDialogProps): ReactNode {
  const [unsent] = useState(() => unsentMessage(channelId));
  const [content, setContent] = useState(unsent?.content ?? '');
  const sendMessage = useSendMessage();

  const handleSend = (): void => {
    if (!content.trim()) return;
    if (unsent !== undefined) changeUnsentMessage(channelId, unsent, '');
    // The dialog closes now and the outcome arrives as a notification (D-116).
    sendMessage.mutate({ channelId, channelName, content });
    onClose();
  };

  const handleClose = (): void => {
    if (unsent !== undefined) changeUnsentMessage(channelId, unsent, content);
    onClose();
  };

  return (
    <Dialog open onClose={handleClose} maxWidth="md" fullWidth>
      <DialogTitle>
        Send Message
        <Typography variant="body2" sx={{
          color: 'text.secondary'
        }}>
          Send a raw message to <strong>{channelName}</strong>
        </Typography>
      </DialogTitle>
      <DialogContent>
        {unsent !== undefined ? (
          <Alert severity="warning">
            {unsent.mayHaveArrived
              ? "It is not known whether this message arrived. Look at the channel's messages before you send it again."
              : 'This message was not sent.'}
          </Alert>
        ) : null}
        <Box sx={{ mt: 1 }}>
          <TextEditor label="Message" value={content} onChange={setContent} language="hl7" height="300px" />
        </Box>
      </DialogContent>
      <DialogActions>
        <Button onClick={handleClose}>
          Cancel
        </Button>
        <Button
          variant="contained"
          onClick={handleSend}
          disabled={!content.trim()}
        >
          Send
        </Button>
      </DialogActions>
    </Dialog>
  );
}
