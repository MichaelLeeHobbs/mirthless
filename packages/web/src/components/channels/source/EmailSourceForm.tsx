import { useEffect, useRef, type ReactNode, type ChangeEvent } from 'react';
import Grid from '@mui/material/Grid';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import FormControlLabel from '@mui/material/FormControlLabel';
import Checkbox from '@mui/material/Checkbox';
import Typography from '@mui/material/Typography';
import type { SourceConnectorFormProps } from './types.js';
import { EMAIL_SOURCE_DEFAULTS } from './connector-defaults.js';
import { TestConnectionButton } from '../../common/TestConnectionButton.js';
import { CertificateSelect } from '../common/CertificateSelect.js';
import { getStr, getNum, getBool, getTlsStr, propertyUpdaters } from '../common/connector-properties.js';

const PROTOCOLS = ['IMAP', 'POP3'] as const;
const POP3_HELP = 'POP3 cannot mark or move an email: each one is deleted from the server once its message is recorded';
/** What a protocol needs in the other settings. Ports: with TLS from the start, and with STARTTLS or none. */
const PROTOCOL_SETTINGS = {
  IMAP: { ports: [993, 143], postAction: 'MARK_READ' },
  POP3: { ports: [995, 110], postAction: 'DELETE' },
} as const;
const POST_ACTIONS = ['DELETE', 'MARK_READ', 'MOVE'] as const;

export function EmailSourceForm({ properties, onChange }: SourceConnectorFormProps): ReactNode {
  const initializedRef = useRef(false);

  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;

    if (Object.keys(properties).length === 0) {
      onChange({ ...EMAIL_SOURCE_DEFAULTS });
    }
  }, [properties, onChange]);

  const { update, updateTls, handleText, handleNumber } = propertyUpdaters(properties, onChange);

  const handleCheck = (key: string) => (_e: ChangeEvent<HTMLInputElement>, checked: boolean): void => {
    update(key, checked);
  };

  const postAction = getStr(properties, 'postAction', 'MARK_READ');
  const pop3 = getStr(properties, 'protocol', 'IMAP') === 'POP3';

  const handleProtocol = (e: ChangeEvent<HTMLInputElement>): void => {
    const protocol = e.target.value === 'POP3' ? 'POP3' : 'IMAP';
    const before = PROTOCOL_SETTINGS[protocol === 'POP3' ? 'IMAP' : 'POP3'];
    const { ports, postAction: action } = PROTOCOL_SETTINGS[protocol];
    const port = getNum(properties, 'port', before.ports[0]);
    onChange({
      ...properties, protocol, postAction: action, port: ports[before.ports.findIndex((usual) => usual === port)] ?? port, ...(protocol === 'POP3' ? { folder: 'INBOX', moveToFolder: '' } : {}),
    });
  };

  return (
    <Grid container spacing={3}>
      <Grid
        size={{
          xs: 12,
          md: 6
        }}>
        <Typography
          variant="subtitle2"
          sx={{
            color: 'text.secondary',
            mb: 2
          }}>
          Connection
        </Typography>

        <TextField
          label="Host"
          value={getStr(properties, 'host', '')}
          onChange={handleText('host')}
          helperText="Mail server hostname"
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Port"
          type="number"
          value={getNum(properties, 'port', PROTOCOL_SETTINGS[pop3 ? 'POP3' : 'IMAP'].ports[0])}
          onChange={handleNumber('port')}
          helperText="Mail server port (1-65535)"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1, max: 65535 } }}
        />

        <FormControlLabel
          control={
            <Checkbox
              checked={getBool(properties, 'secure', true)}
              onChange={handleCheck('secure')}
            />
          }
          label="Use SSL/TLS"
          sx={{ mb: 0, display: 'block' }}
        />

        <FormControlLabel
          control={
            <Checkbox
              checked={getBool(properties, 'requireTLS', false)}
              onChange={handleCheck('requireTLS')}
              disabled={getBool(properties, 'secure', true)}
            />
          }
          label="Require STARTTLS"
          sx={{ mb: 0, display: 'block' }}
        />
        <Typography
          variant="caption"
          sx={{
            color: 'text.secondary',
            display: 'block',
            mb: 2
          }}>
          Without SSL/TLS, the connection is encrypted only if the server offers STARTTLS. Require it so that the password and the emails are never sent in plaintext.
        </Typography>

        <CertificateSelect
          label="Trust CA"
          type="CA"
          value={getTlsStr(properties, 'caCertId') || undefined}
          onChange={(id) => { updateTls('caCertId', id ?? ''); }}
          helperText="CA that signed the mail server's certificate (optional; the public CAs otherwise)"
        />

        <TextField
          label="Username"
          value={getStr(properties, 'username', '')}
          onChange={handleText('username')}
          helperText="Mail account username"
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Password"
          type="password"
          value={getStr(properties, 'password', '')}
          onChange={handleText('password')}
          helperText="Mail account password"
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Protocol"
          value={getStr(properties, 'protocol', 'IMAP')}
          onChange={handleProtocol}
          helperText={pop3 ? POP3_HELP : undefined}
          select
          fullWidth
          sx={{ mb: 2 }}
        >
          {PROTOCOLS.map((p) => (
            <MenuItem key={p} value={p}>{p}</MenuItem>
          ))}
        </TextField>
      </Grid>

      <Grid
        size={{
          xs: 12,
          md: 6
        }}>
        <Typography
          variant="subtitle2"
          sx={{
            color: 'text.secondary',
            mb: 2
          }}>
          Polling & Processing
        </Typography>

        <TextField
          label="Folder"
          value={getStr(properties, 'folder', 'INBOX')}
          onChange={handleText('folder')}
          helperText={pop3 ? 'POP3 has no other folder' : 'Mailbox folder to poll'}
          disabled={pop3 && getStr(properties, 'folder', 'INBOX') === 'INBOX'}
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Polling Interval (ms)"
          type="number"
          value={getNum(properties, 'pollingIntervalMs', 60000)}
          onChange={handleNumber('pollingIntervalMs')}
          helperText="Minimum 1000ms"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1000 } }}
        />

        <TextField
          label="Post Action"
          value={postAction}
          onChange={handleText('postAction')}
          disabled={pop3 && postAction === 'DELETE'}
          select
          fullWidth
          sx={{ mb: 2 }}
        >
          {POST_ACTIONS.map((a) => (
            <MenuItem key={a} value={a}>
              {a === 'DELETE' ? 'Delete' : a === 'MARK_READ' ? 'Mark as Read' : 'Move'}
            </MenuItem>
          ))}
        </TextField>

        {postAction === 'MOVE' && (
          <TextField
            label="Move-To Folder"
            value={getStr(properties, 'moveToFolder', '')}
            onChange={handleText('moveToFolder')}
            helperText="Target folder for processed emails"
            fullWidth
            sx={{ mb: 2 }}
          />
        )}

        <TextField
          label="Subject Filter"
          value={getStr(properties, 'subjectFilter', '')}
          onChange={handleText('subjectFilter')}
          helperText="Only process emails containing this text in subject (leave empty for all)"
          fullWidth
          sx={{ mb: 2 }}
        />

      </Grid>

      <Grid size={12}>
        <TestConnectionButton connectorType="EMAIL" mode="SOURCE" properties={properties} />
      </Grid>
    </Grid>
  );
}
