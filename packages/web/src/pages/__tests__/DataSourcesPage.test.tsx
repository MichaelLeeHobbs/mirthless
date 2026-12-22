import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { darkTheme } from '../../styles/theme.js';

const updateMutate = vi.fn();
const SOURCE = {
  id: 'ds1', name: 'reporting-db', description: '', driver: 'postgres', host: 'db.example.test', port: 5432, database: 'reports', user: 'ro',
  readOnly: true, tls: true, maxConnections: 5, statementTimeoutMs: 30_000, maxRows: 10_000, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
};

vi.mock('../../hooks/use-permissions.js', () => ({ usePermissions: () => ({ has: () => true }) }));
vi.mock('../../hooks/use-datasources.js', () => ({
  useDataSources: () => ({ data: [SOURCE], isLoading: false, isFetching: false, error: null, refetch: vi.fn() }),
  useCreateDataSource: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateDataSource: () => ({ mutate: updateMutate, isPending: false }),
  useDeleteDataSource: () => ({ mutate: vi.fn(), isPending: false }),
  useTestDataSource: () => ({ mutate: vi.fn(), isPending: false }),
}));

import { DataSourcesPage } from '../DataSourcesPage.js';

const field = (label: string | RegExp): HTMLElement => within(screen.getByRole('dialog')).getByLabelText(label);
const type = (label: string | RegExp, value: string): void => { fireEvent.change(field(label), { target: { value } }); };
const save = (): HTMLButtonElement => within(screen.getByRole('dialog')).getByRole<HTMLButtonElement>('button', { name: 'Update' });

beforeEach(() => {
  updateMutate.mockReset();
  render(<ThemeProvider theme={darkTheme}><DataSourcesPage /></ThemeProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Edit data source' }));
});

afterEach(() => { cleanup(); });

describe('editing a data source', () => {
  it('saves another setting without the password', () => {
    type('Max rows', '50');
    expect(field('Password (leave blank to keep)')).toBeTruthy();
    fireEvent.click(save());

    expect(updateMutate).toHaveBeenCalledTimes(1);
    const { id, input } = updateMutate.mock.calls[0]![0] as { id: string; input: Record<string, unknown> };
    expect(id).toBe('ds1');
    expect(input).toMatchObject({ host: 'db.example.test', maxRows: 50 });
    expect(input).not.toHaveProperty('password');
  });

  it.each([
    ['Host', 'other.example.test'], ['Port', '5433'], ['Database', 'other'], ['User', 'other'],
  ])('asks for the password again when the %s changes, until it is changed back', (label, value) => {
    const before = (field(label) as HTMLInputElement).value;
    type(label, value);
    expect(save().disabled).toBe(true);
    expect(screen.getByText(/Type the password again/)).toBeTruthy();

    type(label, before);
    expect(save().disabled).toBe(false);
    expect(screen.queryByText(/Type the password again/)).toBeNull();
  });

  it('asks for the password again when TLS is switched off, and sends the one typed', () => {
    fireEvent.click(field('Encrypt the connection (TLS)'));
    expect(save().disabled).toBe(true);

    type('Password', 'typed');
    fireEvent.click(save());

    expect(updateMutate.mock.calls[0]![0]).toMatchObject({ id: 'ds1', input: { tls: false, password: 'typed' } });
  });
});
