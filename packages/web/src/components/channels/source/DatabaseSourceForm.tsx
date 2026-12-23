import { useEffect, useRef, type ReactNode } from 'react';
import Grid from '@mui/material/Grid';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import FormControlLabel from '@mui/material/FormControlLabel';
import Switch from '@mui/material/Switch';
import Typography from '@mui/material/Typography';
import type { SourceConnectorFormProps } from './types.js';
import { DATABASE_SOURCE_DEFAULTS } from './connector-defaults.js';
import { TestConnectionButton } from '../../common/TestConnectionButton.js';
import { FONT_FAMILY_MONO } from '../../../styles/tokens.js';
import { getStr, getNum, propertyUpdaters } from '../common/connector-properties.js';
import { defaultDatabasePort, DATABASE_UPDATE_MODES, DATABASE_ROW_FORMATS } from '@galvanigraph/core-models';
import { DatabaseVendorField, MysqlServerKeyField, databaseHostHelp, databaseVendor } from '../common/DatabaseVendorField.js';

const UPDATE_MODE_HELP: Readonly<Record<string, string>> = {
  NEVER: 'The UPDATE query does not run, so every poll reads the same rows again unless the SELECT leaves them out',
  ALWAYS: 'Runs after each row, also when its message could not be stored',
  ON_SUCCESS: 'Runs after each row whose message was stored',
  ONCE: 'Runs once per poll, after every row was stored. It marks all rows together, so it cannot name a column, and a row it marks that the SELECT did not return is never sent. ON_SUCCESS with the row\'s key is safer',
} satisfies Record<(typeof DATABASE_UPDATE_MODES)[number], string>;

const COMPARE_HELP = 'Optional: the key of a row and a column that changes with every correction, such as id, version. The UPDATE must compare each of them. Left empty, all columns are compared, and two things can go wrong when the connection breaks or the channel stops in mid-poll: a row is sent twice if the SELECT returns something new each time, such as now(), and a correction is marked as sent without being sent if the SELECT is a procedure or writes to the rows itself';
const COMPARE_UNUSED = 'Used with ALWAYS and ON_SUCCESS only';

export function DatabaseSourceForm({ properties, onChange }: SourceConnectorFormProps): ReactNode {
  const initializedRef = useRef(false);

  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;

    if (Object.keys(properties).length === 0) {
      onChange({ ...DATABASE_SOURCE_DEFAULTS });
    }
  }, [properties, onChange]);

  const { update, handleText, handleNumber } = propertyUpdaters(properties, onChange);
  const marksEachRow = ['ALWAYS', 'ON_SUCCESS'].includes(getStr(properties, 'updateMode', 'NEVER'));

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

        <DatabaseVendorField properties={properties} onChange={onChange} />

        <TextField
          label="Host"
          value={getStr(properties, 'host', 'localhost')}
          onChange={handleText('host')}
          helperText={databaseHostHelp(properties)}
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Port"
          type="number"
          value={getNum(properties, 'port', defaultDatabasePort(databaseVendor(properties)))}
          onChange={handleNumber('port')}
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 1, max: 65535 } }}
        />

        <TextField
          label="Database"
          value={getStr(properties, 'database', '')}
          onChange={handleText('database')}
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Username"
          value={getStr(properties, 'username', '')}
          onChange={handleText('username')}
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Password"
          type="password"
          value={getStr(properties, 'password', '')}
          onChange={handleText('password')}
          fullWidth
          sx={{ mb: 2 }}
        />

        <FormControlLabel
          control={
            <Switch
              checked={properties['tls'] === true}
              onChange={(e) => { update('tls', e.target.checked); }}
            />
          }
          label="Encrypt the connection (TLS)"
          sx={{ mb: 2, display: 'block' }}
        />

        <MysqlServerKeyField properties={properties} onChange={onChange} />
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
          Query
        </Typography>

        <TextField
          label="SELECT Query"
          value={getStr(properties, 'selectQuery', '')}
          onChange={handleText('selectQuery')}
          helperText="SQL query to poll for new messages"
          fullWidth
          multiline
          minRows={3}
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { style: { fontFamily: FONT_FAMILY_MONO } } }}
        />

        <TextField
          label="UPDATE Query (Optional)"
          value={getStr(properties, 'updateQuery', '')}
          onChange={handleText('updateQuery')}
          helperText="SQL query to mark rows as processed"
          fullWidth
          multiline
          minRows={2}
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { style: { fontFamily: FONT_FAMILY_MONO } } }}
        />

        <TextField
          label="Update Mode"
          value={getStr(properties, 'updateMode', 'NEVER')}
          onChange={handleText('updateMode')}
          helperText={UPDATE_MODE_HELP[getStr(properties, 'updateMode', 'NEVER')]}
          select
          fullWidth
          sx={{ mb: 2 }}
        >
          {DATABASE_UPDATE_MODES.map((m) => (
            <MenuItem key={m} value={m}>{m}</MenuItem>
          ))}
        </TextField>

        <TextField
          label="Columns to Compare"
          value={getStr(properties, 'compareColumns', '')}
          onChange={handleText('compareColumns')}
          helperText={marksEachRow ? COMPARE_HELP : COMPARE_UNUSED}
          disabled={!marksEachRow}
          fullWidth
          sx={{ mb: 2 }}
        />

        <TextField
          label="Polling Interval (ms)"
          type="number"
          value={getNum(properties, 'pollingIntervalMs', 5000)}
          onChange={handleNumber('pollingIntervalMs')}
          helperText="How often to poll for new rows"
          fullWidth
          sx={{ mb: 2 }}
          slotProps={{ htmlInput: { min: 100 } }}
        />

        <TextField
          label="Row Format"
          value={getStr(properties, 'rowFormat', 'JSON')}
          onChange={handleText('rowFormat')}
          select
          fullWidth
          sx={{ mb: 2 }}
        >
          {DATABASE_ROW_FORMATS.map((f) => (
            <MenuItem key={f} value={f}>{f}</MenuItem>
          ))}
        </TextField>
      </Grid>

      <Grid size={12}>
        <TestConnectionButton connectorType="DATABASE" mode="SOURCE" properties={properties} />
      </Grid>
    </Grid>
  );
}
