import { describe, expect, it } from 'vitest';
import { WEBHOOK_BODY_VARIABLES, WEBHOOK_PRESETS } from '@galvanigraph/core-models';
import { fillWebhookBody, webhookBodyProblem, type WebhookBodyValues } from '../webhook-body.js';

const valuesOf = (value: (name: string) => string): WebhookBodyValues =>
  Object.fromEntries(WEBHOOK_BODY_VARIABLES.map(({ name }) => [name, value(name)])) as unknown as WebhookBodyValues;
const OFF = { includeErrorText: false, hasKey: false };

describe('fillWebhookBody', () => {
  it('escapes a value, so that it stays one text of the JSON', () => {
    const nasty = 'a "quote", \\ and\na line", "admin": "yes ${key}';

    expect(JSON.parse(fillWebhookBody('{"text":"<${summary}>"}', valuesOf(() => nasty)))).toEqual({ text: `<${nasty}>` });
  });
});

describe('a ready-made body', () => {
  it.each(WEBHOOK_PRESETS)('$name is JSON once filled, and can be saved', ({ body }) => {
    expect(webhookBodyProblem(body, { includeErrorText: false, hasKey: true })).toBeNull();
  });

  it.each(WEBHOOK_PRESETS)('MON-DLV-09: $name cannot hold the error text', ({ body }) => {
    expect(fillWebhookBody(body, valuesOf((name) => `<${name}>`))).not.toContain('<errorMessage>');
  });
});

describe('webhookBodyProblem', () => {
  it.each([
    ['a name it does not have', '{"a":"${message}"}', OFF, 'The body uses ${message}, which a webhook does not have'],
    ['the error text while it is off', '{"a":"${ errorMessage }"}', OFF, 'turn on "Include the error text"'],
    ['the key when none is entered', '{"a":"${key}"}', OFF, 'enter the key'],
    ['a value outside quotation marks', '{"a":${summary}}', OFF, 'The body is not JSON'],
    ['a backslash before a value, which would change its first character', '{"a":"\\${summary}"}', OFF, 'The body is not JSON'],
    ['a text', 'It failed: ${summary}', OFF, 'The body is not JSON'],
  ])('names %s', (_what, body, options, problem) => {
    expect(webhookBodyProblem(body, options)).toContain(problem);
  });

  it('takes the error text and the key once they may be used', () => {
    expect(webhookBodyProblem('{"a":"${errorMessage}","b":"${key}"}', { includeErrorText: true, hasKey: true })).toBeNull();
  });
});
