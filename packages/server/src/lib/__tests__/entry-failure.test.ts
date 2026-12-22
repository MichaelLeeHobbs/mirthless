import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryError } from '../query-error.js';
import { ServiceError } from '../service-error.js';

const error = vi.fn();
vi.mock('../logger.js', () => ({ default: { error } }));

const { restoreFailure } = await import('../entry-failure.js');

beforeEach(() => { error.mockClear(); });

describe('an entry that a restore could not write', () => {
  it('is answered without the statement that failed, which is logged (#688)', () => {
    const text = restoreFailure('Tag "lab"', new QueryError('insert into "tags" ("name") values ($1)', new Error('timeout')));

    expect(text).toBe('Tag "lab": Failed query (timeout)');
    expect(error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ what: 'Tag "lab"', errMsg: 'Failed query (timeout)', statement: 'insert into "tags" ("name") values ($1)' }), expect.any(String),
    );
  });

  it('is only answered when the server refused it', () => {
    expect(restoreFailure('Alert "A"', new ServiceError('INVALID_INPUT', 'no such channel'))).toBe('Alert "A": no such channel');
    expect(error).not.toHaveBeenCalled();
  });

  it('gives the text of a thrown value that is no error', () => {
    expect(restoreFailure('Setting "x"', 'gone')).toBe('Setting "x": gone');
  });
});
