import type { ReactNode } from 'react';
import Box from '@mui/material/Box';
import Checkbox from '@mui/material/Checkbox';
import FormControlLabel from '@mui/material/FormControlLabel';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import type { PartnerAnswer } from '../../../lib/test-case-form.js';
import { CaseText } from './CaseText.js';
import { destinationName, type TestedChannelDestination } from './tested-channel.js';

interface PartnerAnswersProps {
  readonly destinations: readonly TestedChannelDestination[];
  readonly answers: readonly PartnerAnswer[];
  readonly onChange: (answers: readonly PartnerAnswer[]) => void;
}

const NOT_GIVEN = 'NOT_GIVEN';
type Choice = PartnerAnswer['status'] | typeof NOT_GIVEN;

interface AnswerRowProps {
  readonly name: string;
  readonly answer: PartnerAnswer | undefined;
  readonly onChoose: (choice: Choice) => void;
  readonly onChange: (answer: PartnerAnswer) => void;
}

function AnswerRow({ name, answer, onChoose, onChange }: AnswerRowProps): ReactNode {
  return (
    <Box sx={{ py: 1.5, borderTop: 1, borderColor: 'divider' }}>
      <TextField
        select fullWidth size="small" label={name} value={answer?.status ?? NOT_GIVEN}
        onChange={(e) => { onChoose(e.target.value as Choice); }}
      >
        <MenuItem value={NOT_GIVEN}>Not said</MenuItem>
        <MenuItem value="SENT">Takes the message</MenuItem>
        <MenuItem value="ERROR">Fails or refuses it</MenuItem>
      </TextField>
      {answer?.status === 'ERROR' ? (
        <Box sx={{ mt: 1.5 }}>
          <TextField
            fullWidth size="small" label={`Error of ${name}`} value={answer.error ?? ''}
            onChange={(e) => {
              const { error: _before, ...rest } = answer;
              onChange(e.target.value === '' ? rest : { ...rest, error: e.target.value });
            }}
          />
          <FormControlLabel
            control={<Checkbox size="small" checked={answer.final} onChange={(e) => { onChange({ ...answer, final: e.target.checked }); }} />}
            label="A refusal for good: no queue sends it again"
          />
        </Box>
      ) : null}
      {answer !== undefined ? (
        <Box sx={{ mt: 1.5 }}>
          <CaseText label={`Answer of ${name}`} value={answer.content} onChange={(content) => { onChange({ ...answer, content }); }} height="90px" />
        </Box>
      ) : null}
    </Box>
  );
}

export function PartnerAnswers({ destinations, answers, onChange }: PartnerAnswersProps): ReactNode {
  const numbers = [...new Set([...destinations.map((d) => d.metaDataId), ...answers.map((a) => a.metaDataId)])];
  if (numbers.length === 0) return <Typography variant="body2" sx={{ color: 'text.secondary' }}>The channel has no destinations.</Typography>;
  const choose = (metaDataId: number, choice: Choice): void => {
    const others = answers.filter((a) => a.metaDataId !== metaDataId);
    const content = answers.find((a) => a.metaDataId === metaDataId)?.content ?? '';
    onChange(choice === NOT_GIVEN ? others : [...others, { metaDataId, status: choice, content, final: false }]);
  };
  return (
    <>
      {numbers.map((metaDataId) => (
        <AnswerRow
          key={metaDataId}
          name={destinationName(destinations, metaDataId)}
          answer={answers.find((a) => a.metaDataId === metaDataId)}
          onChoose={(choice) => { choose(metaDataId, choice); }}
          onChange={(answer) => { onChange(answers.map((a) => (a.metaDataId === metaDataId ? answer : a))); }}
        />
      ))}
    </>
  );
}
