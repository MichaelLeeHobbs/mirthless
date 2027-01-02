import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { useState, type ReactElement } from 'react';

// Pulls in socket and query wiring.
vi.mock('../../common/TestConnectionButton.js', () => ({
  TestConnectionButton: () => null,
}));

import { TcpMllpDestinationForm } from '../destinations/TcpMllpDestinationForm.js';

let lastProps: Record<string, unknown> = {};

function Harness({ initial }: { initial: Record<string, unknown> }): ReactElement {
  const [props, setProps] = useState<Record<string, unknown>>(initial);
  lastProps = props;
  return <TcpMllpDestinationForm properties={props} onChange={setProps} />;
}

afterEach(() => { cleanup(); lastProps = {}; });

describe('CONN-DST-08: Retry Refusals of a TCP/MLLP destination (#977)', () => {
  const field = (): HTMLInputElement => screen.getByRole('switch', { name: 'Retry Refusals' });

  it('is off for a channel saved without it, and says what on and off do', () => {
    render(<Harness initial={{ host: 'ehr', port: 6661 }} />);
    expect(field().checked).toBe(false);
    expect(document.getElementById(field().getAttribute('aria-describedby')!)?.textContent).toContain('ends in error and the next message goes out');
  });

  it('is kept when it is turned on', () => {
    render(<Harness initial={{ host: 'ehr', port: 6661 }} />);
    fireEvent.click(field());
    expect(lastProps).toEqual({ host: 'ehr', port: 6661, retryRefusals: true });
  });
});
