import { expect, it } from 'vitest';
import { updateScheduleSchema } from '../pruner-scheduler.routes.js';

const paths = (body: unknown): unknown => updateScheduleSchema.safeParse(body).error?.issues.map(({ path }) => path) ?? 'taken';

it.each([
  ['a field with its revision', { enabled: true, revisions: { enabled: 3 } }, 'taken'],
  ['a field without one', { cronExpression: '0 3 * * *' }, 'taken'],
  ['both, one with its revision', { enabled: true, cronExpression: '0 3 * * *', revisions: { cronExpression: 3 } }, 'taken'],
  ['a revision of the switch, which it leaves out', { cronExpression: '0 3 * * *', revisions: { enabled: 3 } }, [['revisions', 'enabled']]],
  ['a revision of the schedule, which it leaves out', { enabled: true, revisions: { enabled: 3, cronExpression: 7 } }, [['revisions', 'cronExpression']]],
])('a change of the schedule that gives %s (#655)', (_what, body, answer) => {
  expect(paths(body)).toEqual(answer);
});
