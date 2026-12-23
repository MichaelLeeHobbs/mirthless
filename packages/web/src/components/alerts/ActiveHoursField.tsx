import type { ReactNode } from 'react';
import Autocomplete from '@mui/material/Autocomplete';
import Checkbox from '@mui/material/Checkbox';
import FormControlLabel from '@mui/material/FormControlLabel';
import FormGroup from '@mui/material/FormGroup';
import FormHelperText from '@mui/material/FormHelperText';
import TextField from '@mui/material/TextField';
import { WEEKDAYS, type ActiveHours, type Weekday } from '@galvanigraph/core-models';
import { FieldRow, OptionalFields } from './TriggerFields.js';

const DAY_LABELS: Readonly<Record<Weekday, string>> = {
  MON: 'Mon', TUE: 'Tue', WED: 'Wed', THU: 'Thu', FRI: 'Fri', SAT: 'Sat', SUN: 'Sun',
};

// The list a browser gives has the named zones, and not always UTC.
const TIME_ZONES: readonly string[] = [...new Set(['UTC', ...Intl.supportedValuesOf('timeZone')])];

const officeHours = (): ActiveHours => ({
  days: ['MON', 'TUE', 'WED', 'THU', 'FRI'], start: '08:00', end: '18:00', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
});

function endHelp({ start, end }: ActiveHours): string {
  if (end === '') return 'Enter a time.';
  if (end === start) return 'The whole day.';
  return end < start ? 'On the next day.' : ' ';
}

interface ActiveHoursFieldProps {
  readonly value: ActiveHours | null;
  readonly onChange: (value: ActiveHours | null) => void;
}

export function ActiveHoursField({ value, onChange }: ActiveHoursFieldProps): ReactNode {
  return (
    <OptionalFields label="Only during active hours" checked={value !== null} onChange={(on) => { onChange(on ? officeHours() : null); }}>
      {value === null ? null : <HoursFields value={value} onChange={onChange} />}
    </OptionalFields>
  );
}

function HoursFields({ value, onChange }: { readonly value: ActiveHours; readonly onChange: (value: ActiveHours) => void }): ReactNode {
  const zones = TIME_ZONES.includes(value.timeZone) ? TIME_ZONES : [value.timeZone, ...TIME_ZONES];
  const time = (label: string, at: 'start' | 'end', help: string): ReactNode => (
    <TextField
      label={label} type="time" size="small" value={value[at]} error={value[at] === ''} helperText={help}
      onChange={(e) => { onChange({ ...value, [at]: e.target.value }); }}
      slotProps={{ inputLabel: { shrink: true } }}
      sx={{ width: { xs: 'calc(50% - 8px)', sm: 160 } }}
    />
  );
  return (
    <>
      <FormGroup row role="group" aria-label="Active days" sx={{ columnGap: 1 }}>
        {WEEKDAYS.map((day) => (
          <FormControlLabel
            key={day}
            label={DAY_LABELS[day]}
            control={<Checkbox
              size="small" checked={value.days.includes(day)}
              onChange={(_e, on) => { onChange({ ...value, days: WEEKDAYS.filter((d) => (d === day ? on : value.days.includes(d))) }); }}
            />}
          />
        ))}
      </FormGroup>
      {value.days.length === 0 ? <FormHelperText error>Choose at least one day.</FormHelperText> : null}
      <FieldRow>
        {time('From', 'start', value.start === '' ? 'Enter a time.' : ' ')}
        {time('To', 'end', endHelp(value))}
        <Autocomplete
          options={zones} value={value.timeZone} disableClearable size="small"
          onChange={(_e, timeZone) => { onChange({ ...value, timeZone }); }}
          renderInput={(params) => <TextField {...params} label="Time zone" />}
          sx={{ width: { xs: '100%', sm: 260 } }}
        />
      </FieldRow>
      <FormHelperText>Time outside these hours does not count as silence, and no alert is sent then.</FormHelperText>
    </>
  );
}
