import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@mui/material/styles';
import { useState, type ReactElement } from 'react';
import { darkTheme } from '../../../styles/theme.js';

// Pulls in socket and query wiring.
vi.mock('../../common/TestConnectionButton.js', () => ({
  TestConnectionButton: () => null,
}));

// HttpSourceForm imports CertificateSelect.
vi.mock('../../../hooks/use-certificates.js', () => ({
  useCertificates: () => ({ data: [], isLoading: false }),
}));

import { TcpMllpSourceForm } from '../source/TcpMllpSourceForm.js';
import { TcpMllpDestinationForm } from '../destinations/TcpMllpDestinationForm.js';
import { HttpSourceForm } from '../source/HttpSourceForm.js';
import { FhirDestinationForm } from '../destinations/FhirDestinationForm.js';
import { HttpDestinationForm } from '../destinations/HttpDestinationForm.js';
import { SmtpDestinationForm } from '../destinations/SmtpDestinationForm.js';

interface FormLike {
  (props: { properties: Record<string, unknown>; onChange: (p: Record<string, unknown>) => void }): ReactElement | null;
}

let lastProps: Record<string, unknown> = {};

function Harness({ Form, initial }: { Form: FormLike; initial: Record<string, unknown> }): ReactElement {
  const [props, setProps] = useState<Record<string, unknown>>(initial);
  lastProps = props;
  return <Form properties={props} onChange={(p) => { setProps(p); lastProps = p; }} />;
}

function renderForm(Form: FormLike, initial: Record<string, unknown>): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider theme={darkTheme}>
        <Harness Form={Form} initial={initial} />
      </ThemeProvider>
    </QueryClientProvider>,
  );
}

function selectOption(triggerLabel: string, optionName: string | RegExp): void {
  fireEvent.mouseDown(screen.getByLabelText(triggerLabel));
  const listbox = screen.getByRole('listbox');
  fireEvent.click(within(listbox).getByRole('option', { name: optionName }));
}

function typeNumber(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

afterEach(() => { cleanup(); lastProps = {}; });

describe('TcpMllpSourceForm — MLLP runtime options', () => {
  it('renders the response mode, charset, and max frame controls', () => {
    renderForm(TcpMllpSourceForm as unknown as FormLike, { ...{}, responseMode: 'AUTO_ACK', charset: 'utf-8', maxFrameBytes: 52428800 });
    expect(screen.getByLabelText('Response Mode')).toBeTruthy();
    expect(screen.getByLabelText('Charset')).toBeTruthy();
    expect(screen.getByLabelText('Max Frame Bytes')).toBeTruthy();
  });

  it('writes responseMode=PASSTHROUGH when selected', () => {
    renderForm(TcpMllpSourceForm as unknown as FormLike, { responseMode: 'AUTO_ACK', charset: 'utf-8', maxFrameBytes: 52428800 });
    selectOption('Response Mode', /Passthrough/);
    expect(lastProps['responseMode']).toBe('PASSTHROUGH');
  });

  it('writes a valid Node encoding token for charset', () => {
    renderForm(TcpMllpSourceForm as unknown as FormLike, { responseMode: 'AUTO_ACK', charset: 'utf-8', maxFrameBytes: 52428800 });
    selectOption('Charset', 'ISO-8859-1 (Latin-1)');
    expect(lastProps['charset']).toBe('latin1');
  });

  it('writes maxFrameBytes as a number', () => {
    renderForm(TcpMllpSourceForm as unknown as FormLike, { responseMode: 'AUTO_ACK', charset: 'utf-8', maxFrameBytes: 52428800 });
    typeNumber('Max Frame Bytes', '1048576');
    expect(lastProps['maxFrameBytes']).toBe(1048576);
  });
});

describe('TcpMllpDestinationForm — runtime options', () => {
  it('renders the acquire-timeout and charset controls', () => {
    renderForm(TcpMllpDestinationForm as unknown as FormLike, { acquireTimeoutMs: 30000, charset: 'utf-8' });
    expect(screen.getByLabelText('Acquire Timeout (ms)')).toBeTruthy();
    expect(screen.getByLabelText('Charset')).toBeTruthy();
  });

  it('writes acquireTimeoutMs as a number', () => {
    renderForm(TcpMllpDestinationForm as unknown as FormLike, { acquireTimeoutMs: 30000, charset: 'utf-8' });
    typeNumber('Acquire Timeout (ms)', '5000');
    expect(lastProps['acquireTimeoutMs']).toBe(5000);
  });

  it('writes charset token when selected', () => {
    renderForm(TcpMllpDestinationForm as unknown as FormLike, { acquireTimeoutMs: 30000, charset: 'utf-8' });
    selectOption('Charset', 'US-ASCII');
    expect(lastProps['charset']).toBe('ascii');
  });
});

describe.each([
  ['HttpDestinationForm', HttpDestinationForm as unknown as FormLike, { url: 'http://lis' }],
  ['FhirDestinationForm', FhirDestinationForm as unknown as FormLike, { baseUrl: 'https://f/r4' }],
])('%s — answer size', (_name, Form, saved) => {
  it('shows the default for a channel saved without it, and writes a number', () => {
    renderForm(Form, saved);
    expect(screen.getByLabelText('Max Response Bytes')).toHaveProperty('value', '52428800');
    typeNumber('Max Response Bytes', '1024');
    expect(lastProps['maxResponseBytes']).toBe(1024);
  });
});

describe('HttpDestinationForm — accepted statuses', () => {
  it('shows none, those the API stored as a list, and those typed, and writes what is typed', () => {
    renderForm(HttpDestinationForm as unknown as FormLike, { url: 'http://lis' });
    expect(screen.getByLabelText('Accepted Status Codes')).toHaveProperty('value', '');
    cleanup();
    renderForm(HttpDestinationForm as unknown as FormLike, { url: 'http://lis', acceptedStatusCodes: [404, 409] });
    expect(screen.getByLabelText('Accepted Status Codes')).toHaveProperty('value', '404, 409');
    typeNumber('Accepted Status Codes', '404,');
    expect(lastProps['acceptedStatusCodes']).toBe('404,');
  });
});

describe('CONN-HTTP-11 and 12: the binary settings of HTTP', () => {
  it.each([
    ['source', HttpSourceForm, 'Binary: decode the response from base64', 'responseBinary', 'Binary Content Types', 'binaryContentTypes'],
    ['destination', HttpDestinationForm, 'Binary: decode the content from base64', 'binary', 'Binary Response Types', 'responseBinaryContentTypes'],
  ])('are off for a %s saved without them, and written when set', (_what, Form, toggle, flag, field, pattern) => {
    renderForm(Form as unknown as FormLike, { scheme: 'HTTP', url: 'http://lis' });
    expect(screen.getByLabelText(toggle)).toHaveProperty('checked', false);
    fireEvent.click(screen.getByLabelText(toggle));
    fireEvent.change(screen.getByLabelText(field), { target: { value: 'image/.*' } });
    expect(lastProps).toMatchObject({ [flag]: true, [pattern]: 'image/.*' });
  });

  it.each([
    ['source', HttpSourceForm, 'Binary Content Types', 'binaryContentTypes'],
    ['destination', HttpDestinationForm, 'Binary Response Types', 'responseBinaryContentTypes'],
  ])('say what is wrong with a pattern of a %s that does not compile', (_what, Form, field, pattern) => {
    renderForm(Form as unknown as FormLike, { scheme: 'HTTP', url: 'http://lis', [pattern]: 'image/(' });
    expect(screen.getByLabelText(field).getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText(/Unterminated group/)).toBeDefined();
  });
});

describe('the sign-in of an HTTP connector', () => {
  const Source = HttpSourceForm as unknown as FormLike;
  const Destination = HttpDestinationForm as unknown as FormLike;
  const type = (label: string, value: string): void => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };

  it('is none for a source without one, and says what that means', () => {
    renderForm(Source, { scheme: 'HTTP' });
    expect(screen.getByLabelText('Sign-in').textContent).toBe('None');
    expect(screen.getByText('Anyone who can reach the port can send messages')).toBeDefined();
  });

  it('keeps only the settings of the type that is chosen', () => {
    renderForm(Source, { scheme: 'HTTP' });
    selectOption('Sign-in', 'Basic');
    type('Username', 'lab');
    type('Password', 'pw');
    expect(lastProps['auth']).toEqual({ type: 'BASIC', username: 'lab', password: 'pw' });
    cleanup();
    renderForm(Source, lastProps);
    selectOption('Sign-in', 'Bearer token');
    expect(lastProps['auth']).toEqual({ type: 'TOKEN', token: '' });
    expect(screen.getByLabelText('Token')).toHaveProperty('type', 'password');
    type('Token', 't');
    expect(lastProps['auth']).toEqual({ type: 'TOKEN', token: 't' });
    cleanup();
    renderForm(Source, lastProps);
    selectOption('Sign-in', 'None');
    expect(lastProps['auth']).toBeUndefined();
  });

  it('starts a source\'s Digest sign-in with what most clients know', () => {
    renderForm(Source, { scheme: 'HTTP', auth: { type: 'TOKEN', token: 't' } });
    selectOption('Sign-in', 'Digest');
    expect(lastProps['auth']).toEqual({ type: 'DIGEST', username: '', password: '', realm: 'GalvaniGraph', algorithm: 'MD5' });
    cleanup();
    renderForm(Source, lastProps);
    selectOption('Algorithm', 'SHA-256');
    expect(lastProps['auth']).toMatchObject({ algorithm: 'SHA-256', realm: 'GalvaniGraph' });
  });

  it('shows what a Digest sign-in that was saved without a realm or an algorithm does', () => {
    renderForm(Source, { scheme: 'HTTP', auth: { type: 'DIGEST', username: 'lab', password: 'pw' } });
    expect(screen.getByLabelText('Realm')).toHaveProperty('value', 'GalvaniGraph');
    expect(screen.getByLabelText('Algorithm').textContent).toBe('MD5');
  });

  it('asks only for the login on a destination, whose partner says the rest', () => {
    renderForm(Destination, { url: 'http://lis' });
    selectOption('Sign-in', 'Digest');
    expect(lastProps['auth']).toEqual({ type: 'DIGEST', username: '', password: '' });
  });

  it('asks for what an OAuth2 server needs, with a scope that may be left out', () => {
    renderForm(Destination, { url: 'http://lis' });
    selectOption('Sign-in', 'OAuth2 client credentials');
    const auth = { type: 'OAUTH2', endpoint: '', clientId: '', clientSecret: '', scope: '', clientAuth: 'HEADER' };
    expect(lastProps['auth']).toEqual(auth);
    cleanup();
    renderForm(Destination, lastProps);
    expect(screen.getAllByText(/is required: the channel does not deploy without it$/).map(({ textContent }) => textContent?.split(' is ')[0])).toEqual(['Token URL', 'Client ID', 'Client Secret']);
    expect(screen.getByLabelText('Client Secret')).toHaveProperty('type', 'password');
    selectOption('Send the Secret', 'In the body');
    expect(lastProps['auth']).toEqual({ ...auth, clientAuth: 'BODY' });
  });

  it('hides what is secret, and says which setting is missing', () => {
    renderForm(Source, { scheme: 'HTTP', auth: { type: 'BASIC', username: '', password: 'pw' } });
    expect(screen.getByLabelText('Password')).toHaveProperty('type', 'password');
    expect(screen.getByText('Username is required: the channel does not deploy without it')).toBeDefined();
    expect(screen.queryByText(/^Password is required/)).toBeNull();
  });

  it('may have a blank password on a destination, whose partner may take a key as the user name alone', () => {
    renderForm(Destination, { url: 'http://lis', auth: { type: 'BASIC', username: 'key', password: '' } });
    expect(screen.queryByText(/is required/)).toBeNull();
  });

  it('says that a password is missing which an import left out', () => {
    renderForm(Destination, { url: 'http://lis', auth: { type: 'BASIC', username: 'svc' } });
    expect(screen.getByText('Password is required: the channel does not deploy without it')).toBeDefined();
  });

  it('says of a sign-in it does not know that the channel does not deploy, and can remove it', () => {
    renderForm(Source, { scheme: 'HTTP', auth: { type: 'basic', username: 'a', password: 'b' } });
    expect(screen.getByText('The channel does not deploy with this sign-in: choose another')).toBeDefined();
    expect(screen.queryByText('Anyone who can reach the port can send messages')).toBeNull();
    selectOption('Sign-in', 'None');
    expect(lastProps['auth']).toBeUndefined();
  });

  it('shows old credentials without a user name as the deploy check reads them', () => {
    renderForm(Destination, { url: 'http://lis', basicAuth: { password: 'pw' } });
    expect(screen.getByText('Username is required: the channel does not deploy without it')).toBeDefined();
    cleanup();
    renderForm(Destination, { url: 'http://lis', basicAuth: { username: '', password: 'pw' } });
    expect(screen.getByLabelText('Sign-in').textContent).toBe('None');
  });

  it('shows the credentials a destination was saved with before D-651, and saves them the new way', () => {
    renderForm(Destination, { url: 'http://lis', basicAuth: { username: 'svc', password: 'pw' } });
    expect(screen.getByLabelText('Username')).toHaveProperty('value', 'svc');
    type('Username', 'other');
    expect(lastProps).toEqual({ url: 'http://lis', auth: { type: 'BASIC', username: 'other', password: 'pw' } });
  });
});

describe('HttpDestinationForm — query parameters', () => {
  it('shows those that are saved, and writes what is typed', () => {
    renderForm(HttpDestinationForm as unknown as FormLike, { url: 'http://lis', headers: {}, parameters: { site: 'north' } });
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: '${site}' } });
    expect(lastProps['parameters']).toEqual({ site: '${site}' });
    fireEvent.click(screen.getByRole('button', { name: 'Add Parameter' }));
    fireEvent.change(screen.getAllByLabelText('Name')[1]!, { target: { value: 'unit' } });
    expect(lastProps['parameters']).toEqual({ site: '${site}', unit: '' });
  });
});

describe('CONN-HTTP-14: the parts of a form of an HTTP destination', () => {
  const Form = HttpDestinationForm as unknown as FormLike;
  const type = (label: string, value: string): void => { fireEvent.change(screen.getByLabelText(label), { target: { value } }); };

  it('are none until one is added, and written as typed', () => {
    renderForm(Form, { url: 'http://lis' });
    expect(screen.queryByRole('group', { name: 'Part 1' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add part' }));
    expect(lastProps['formParts']).toEqual([{ name: '', content: '' }]);
    type('Part Name', 'report');
    type('File Name', 'a.pdf');
    type('Part Content Type', 'application/pdf');
    type('Part Content', '${msg}');
    fireEvent.click(screen.getByLabelText('Decode this part from base64'));
    expect(lastProps['formParts']).toEqual([{ name: 'report', filename: 'a.pdf', contentType: 'application/pdf', content: '${msg}', base64: true }]);
  });

  it('keep the others as they are when one changes or goes', () => {
    const [mrn, report] = [{ name: 'mrn', content: '1' }, { name: 'report', content: '${msg}', base64: true }];
    renderForm(Form, { url: 'http://lis', formParts: [mrn, report] });
    const first = within(screen.getByRole('group', { name: 'Part 1' }));
    fireEvent.change(first.getByLabelText('Part Content'), { target: { value: '2' } });
    expect(lastProps['formParts']).toEqual([{ name: 'mrn', content: '2' }, report]);
    fireEvent.click(first.getByRole('button', { name: 'Remove part' }));
    expect(lastProps['formParts']).toEqual([report]);
  });

  it('take the place of the content type and of binary, which can still be turned off', () => {
    const formParts = [{ name: 'a', content: 'b' }];
    renderForm(Form, { url: 'http://lis', formParts });
    expect(screen.getByLabelText('Content Type')).toHaveProperty('disabled', true);
    expect(screen.getByLabelText('Binary: decode the content from base64')).toHaveProperty('disabled', true);
    cleanup();
    renderForm(Form, { url: 'http://lis', formParts, binary: true });
    fireEvent.click(screen.getByLabelText('Binary: decode the content from base64'));
    expect(lastProps['binary']).toBe(false);
  });
});

describe('HttpSourceForm — error/body-size options', () => {
  it('CONN-HTTP-13: leaves forms as they are until reading them is turned on', () => {
    renderForm(HttpSourceForm as unknown as FormLike, { scheme: 'HTTP' });
    const toggle = screen.getByLabelText('Read multipart forms into a JSON message of their parts');
    expect(toggle).toHaveProperty('checked', false);
    fireEvent.click(toggle);
    expect(lastProps).toMatchObject({ readForms: true });
  });

  it('renders the error status and max-body controls', () => {
    renderForm(HttpSourceForm as unknown as FormLike, { scheme: 'HTTP', tls: {}, errorStatusCode: 500, maxBodyBytes: 52428800 });
    expect(screen.getByLabelText('Error Status Code')).toBeTruthy();
    expect(screen.getByLabelText('Max Body Bytes')).toBeTruthy();
  });

  it('writes errorStatusCode and maxBodyBytes as numbers', () => {
    renderForm(HttpSourceForm as unknown as FormLike, { scheme: 'HTTP', tls: {}, errorStatusCode: 500, maxBodyBytes: 52428800 });
    typeNumber('Error Status Code', '503');
    expect(lastProps['errorStatusCode']).toBe(503);
    typeNumber('Max Body Bytes', '1024');
    expect(lastProps['maxBodyBytes']).toBe(1024);
  });

  it('takes several methods, shows the one an older channel was saved with, and never writes none', () => {
    renderForm(HttpSourceForm as unknown as FormLike, { scheme: 'HTTP', tls: {}, method: 'post' });
    expect(screen.getByLabelText('Allowed Methods').textContent).toBe('POST');
    selectOption('Allowed Methods', 'GET');
    expect(lastProps['method']).toEqual(['GET', 'POST']);
    fireEvent.click(screen.getByRole('option', { name: 'POST' }));
    fireEvent.click(screen.getByRole('option', { name: 'GET' }));
    expect(lastProps['method']).toEqual(['GET']);
  });

  it('writes what the answer is made of: a status as a number or a ${name}, headers, and a map variable', () => {
    renderForm(HttpSourceForm as unknown as FormLike, { scheme: 'HTTP', tls: {}, responseHeaders: { Location: '/x' } });
    const status = screen.getByLabelText('Response Status Code') as HTMLInputElement;
    expect(status.value).toBe('200');
    fireEvent.change(status, { target: { value: '201' } });
    expect(lastProps['responseStatusCode']).toBe(201);
    fireEvent.change(status, { target: { value: '${status}' } });
    expect(lastProps['responseStatusCode']).toBe('${status}');
    expect(status.value).toBe('${status}');
    fireEvent.change(screen.getByLabelText('Value'), { target: { value: '/orders/${id}' } });
    expect(lastProps['responseHeaders']).toEqual({ Location: '/orders/${id}' });
    fireEvent.change(screen.getByLabelText('Response Headers Variable'), { target: { value: 'replyHeaders' } });
    expect(lastProps['responseHeadersVariable']).toBe('replyHeaders');
  });

  it('writes whether paths below the path are accepted', () => {
    renderForm(HttpSourceForm as unknown as FormLike, { scheme: 'HTTP', tls: {} });
    fireEvent.click(screen.getByLabelText('Accept paths below it too'));
    expect(lastProps['matchSubpaths']).toBe(true);
  });

  it('shows UTF-8 for a channel saved without a body charset, and writes the one chosen', () => {
    renderForm(HttpSourceForm as unknown as FormLike, { scheme: 'HTTP', tls: {} });
    expect(screen.getByLabelText('Body Charset').textContent).toBe('UTF-8');
    selectOption('Body Charset', 'Binary (keep bytes as base64)');
    expect(lastProps['bodyCharset']).toBe('base64');
  });

  it('shows the body charset a channel was saved with', () => {
    renderForm(HttpSourceForm as unknown as FormLike, { scheme: 'HTTP', tls: {}, bodyCharset: 'windows-1252' });
    expect(screen.getByLabelText('Body Charset').textContent).toBe('Windows-1252');
  });
});

describe('SmtpDestinationForm — requireTLS', () => {
  it('renders the Require STARTTLS switch and toggles requireTLS', () => {
    renderForm(SmtpDestinationForm as unknown as FormLike, { secure: false, requireTLS: false });
    const toggle = screen.getByLabelText('Require STARTTLS');
    expect(toggle).toBeTruthy();
    fireEvent.click(toggle);
    expect(lastProps['requireTLS']).toBe(true);
  });

  it('disables Require STARTTLS when Use TLS/SSL is on', () => {
    renderForm(SmtpDestinationForm as unknown as FormLike, { secure: true, requireTLS: false });
    expect((screen.getByLabelText('Require STARTTLS') as HTMLInputElement).disabled).toBe(true);
  });
});
