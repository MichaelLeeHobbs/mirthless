import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DICOM_POST_ACTIONS } from '@galvanigraph/core-models';

vi.mock('../../common/TestConnectionButton.js', () => ({ TestConnectionButton: () => null }));

import { DicomSourceForm } from '../source/DicomSourceForm.js';
import { DICOM_SOURCE_DEFAULTS } from '../source/connector-defaults.js';

afterEach(cleanup);

describe('the post action of a DICOM source', () => {
  const onChange = vi.fn();
  const show = (postAction: string): void => { render(<DicomSourceForm properties={{ ...DICOM_SOURCE_DEFAULTS, postAction }} onChange={onChange} />); };

  it.each([
    ['DELETE', 'cannot be reprocessed'],
    ['MOVE', 'or once its message is deleted'],
    ['WITH_MESSAGE', 'It goes when the message is deleted or pruned'],
    ['NONE', 'Nothing here removes it'],
  ])('says what becomes of the images with %s', (postAction, says) => {
    show(postAction);
    expect(screen.getByLabelText('Post Action').parentElement?.parentElement?.textContent).toContain(says);
  });

  it('offers every action that a channel can have', () => {
    show('DELETE');
    fireEvent.mouseDown(screen.getByLabelText('Post Action'));
    expect(screen.getAllByRole('option').map((option) => option.getAttribute('data-value')).sort()).toEqual([...DICOM_POST_ACTIONS].sort());
    fireEvent.click(screen.getByRole('option', { name: 'Delete with the message' }));
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ postAction: 'WITH_MESSAGE' }));
  });
});
