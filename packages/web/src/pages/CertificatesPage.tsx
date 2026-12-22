import { useState, type ReactNode } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Paper from '@mui/material/Paper';
import Button from '@mui/material/Button';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Alert from '@mui/material/Alert';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import TextField from '@mui/material/TextField';
import MenuItem from '@mui/material/MenuItem';
import AddIcon from '@mui/icons-material/Add';
import EditIcon from '@mui/icons-material/Edit';
import DeleteIcon from '@mui/icons-material/Delete';
import SecurityIcon from '@mui/icons-material/Security';
import { CERTIFICATE_TYPE, type CertificateType } from '@galvanigraph/core-models';
import { ConfirmDialog } from '../components/common/ConfirmDialog.js';
import { PageHeader } from '../components/common/PageHeader.js';
import { EmptyState } from '../components/common/states/EmptyState.js';
import { ErrorState } from '../components/common/states/ErrorState.js';
import { TableSkeleton } from '../components/common/states/LoadingState.js';
import {
  useCertificates,
  useCertificate,
  useCreateCertificate,
  useUpdateCertificate,
  useDeleteCertificate,
  type CertificateDetail,
  type CertificateSummary,
} from '../hooks/use-certificates.js';
import { expiryColor, expiryDays, expiryLabel } from '../lib/certificate-expiry.js';
import { formatTimestamp } from '../lib/format.js';
import { FONT_FAMILY_MONO } from '../styles/tokens.js';

interface CertificateForm {
  readonly name: string;
  readonly description: string;
  readonly type: CertificateType;
  readonly certificatePem: string;
}

const BLANK: CertificateForm = { name: '', description: '', type: CERTIFICATE_TYPE.CA, certificatePem: '' };

function formOf(cert: CertificateSummary | CertificateDetail | null): CertificateForm {
  if (cert === null) return BLANK;
  return {
    name: cert.name,
    description: cert.description ?? '',
    type: cert.type,
    certificatePem: 'certificatePem' in cert ? cert.certificatePem : '',
  };
}

/** Only what differs from what is stored: a certificate has no revision that would refuse a save made on an older one (D-441). */
function changesTo(stored: CertificateForm, typed: Partial<CertificateForm>): Partial<CertificateForm> {
  return Object.fromEntries(
    Object.entries(typed).filter(([key, value]) => value !== stored[key as keyof CertificateForm]),
  );
}

const CERT_TYPES = [
  CERTIFICATE_TYPE.CA,
  CERTIFICATE_TYPE.CLIENT,
  CERTIFICATE_TYPE.SERVER,
  CERTIFICATE_TYPE.KEYPAIR,
] as const;

export function CertificatesPage(): ReactNode {
  const { data: certificates, isLoading, error, isFetching, refetch } = useCertificates();
  const createCertificate = useCreateCertificate();
  const updateCertificate = useUpdateCertificate();
  const deleteCertificate = useDeleteCertificate();

  const [dialogOpen, setDialogOpen] = useState(false);
  /** The row the dialog was opened from; null while adding a certificate. */
  const [editing, setEditing] = useState<CertificateSummary | null>(null);
  const [typed, setTyped] = useState<Partial<CertificateForm>>({});
  /** The server never sends a stored key, so an empty field says nothing about it (#645). */
  const [typedKey, setTypedKey] = useState('');
  const [confirmRemoveKey, setConfirmRemoveKey] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<CertificateSummary | null>(null);

  const { data: editingDetail, error: detailError, refetch: readDetail } = useCertificate(editing?.id ?? '');
  const certificateUnread = editing !== null && !editingDetail;
  const stored = editingDetail ?? editing;
  const form: CertificateForm = { ...formOf(stored), ...typed };
  const changes = changesTo(formOf(stored), typed);
  const keyGiven = typedKey.trim().length > 0;
  const keyStored = stored?.hasPrivateKey === true;
  const saving = createCertificate.isPending || updateCertificate.isPending;
  const complete = form.name.trim().length > 0
    && (form.certificatePem.trim().length > 0 || (certificateUnread && typed.certificatePem === undefined));
  const hasChanges = editing === null || keyGiven || Object.keys(changes).length > 0;

  // Held as an edit, a value put back would hide a newer one and be saved over it.
  const change = (fields: Partial<CertificateForm>): void => { setTyped((before) => changesTo(formOf(stored), { ...before, ...fields })); };

  const openDialog = (cert: CertificateSummary | null): void => {
    setEditing(cert);
    setTyped({});
    setTypedKey('');
    setDialogError(null);
    setDialogOpen(true);
  };

  const handleClose = (): void => {
    setDialogOpen(false);
    setEditing(null);
    setTyped({});
    setTypedKey('');
    setDialogError(null);
  };

  const handleSave = (): void => {
    const answered = {
      onSuccess: () => { handleClose(); },
      onError: (err: Error) => { setDialogError(err.message); },
    };
    const key = keyGiven ? { privateKeyPem: typedKey } : {};
    if (editing) {
      updateCertificate.mutate({ id: editing.id, input: { ...changes, ...key } }, answered);
      return;
    }
    const { description, ...required } = form;
    createCertificate.mutate({ ...required, ...(description.length > 0 ? { description } : {}), ...key }, answered);
  };

  const handleRemoveKey = (): void => {
    if (!editing) return;
    setDialogError(null);
    updateCertificate.mutate(
      { id: editing.id, input: { privateKeyPem: null } },
      {
        onError: (err) => { setDialogError(err.message); },
        onSettled: () => { setConfirmRemoveKey(false); },
      },
    );
  };

  const handleDeleteClick = (cert: CertificateSummary): void => {
    setDeleteTarget(cert);
  };

  const handleDeleteConfirm = (): void => {
    if (deleteTarget) {
      deleteCertificate.mutate(deleteTarget.id, {
        onSuccess: () => { setDeleteTarget(null); },
      });
    }
  };

  const handleDeleteCancel = (): void => {
    setDeleteTarget(null);
  };

  return (
    <Box>
      <PageHeader
        title="Certificates"
        description="Manage SSL/TLS certificates and key pairs for secure connectors."
        isFetching={isFetching && !isLoading}
        actions={
          <Button variant="contained" startIcon={<AddIcon />} onClick={() => { openDialog(null); }}>
            Add Certificate
          </Button>
        }
      />

      <Alert severity="info" sx={{ mb: 2 }}>
        HTTP, Kafka and AMQP connectors use the certificates stored here, by ID. The server resolves the referenced material to PEM at
        deploy time — no key material leaves this store through the API.
      </Alert>

      {error && (
        <ErrorState title="Couldn't load certificates" error={error} onRetry={() => void refetch()} sx={{ mb: 2 }} />
      )}

      <TableContainer component={Paper}>
        <Table>
          <TableHead>
            <TableRow>
              <TableCell>Name</TableCell>
              <TableCell>Type</TableCell>
              <TableCell>Subject</TableCell>
              <TableCell>Issuer</TableCell>
              <TableCell>Expiry</TableCell>
              <TableCell>Private Key</TableCell>
              <TableCell align="right">Actions</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {isLoading ? (
              <TableSkeleton rows={6} columns={7} />
            ) : certificates && certificates.length > 0 ? (
              certificates.map((cert) => {
                  const days = expiryDays(cert.notAfter);
                  const color = expiryColor(days);
                  return (
                    <TableRow key={cert.id} hover>
                      <TableCell>
                        <Typography variant="body2" sx={{ fontWeight: 500 }}>{cert.name}</Typography>
                        {cert.description ? (
                          <Typography variant="caption" sx={{
                            color: 'text.secondary'
                          }}>{cert.description}</Typography>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        <Chip label={cert.type} size="small" variant="outlined" />
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2">{cert.subject}</Typography>
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2">{cert.issuer}</Typography>
                      </TableCell>
                      <TableCell>
                        <Chip label={expiryLabel(days)} size="small" color={color} />
                        <Typography
                          variant="caption"
                          sx={{
                            display: 'block',
                            color: 'text.secondary'
                          }}>
                          {formatTimestamp(cert.notBefore, { dateOnly: true })} - {formatTimestamp(cert.notAfter, { dateOnly: true })}
                        </Typography>
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2">{cert.hasPrivateKey ? 'Stored' : 'None'}</Typography>
                      </TableCell>
                      <TableCell align="right">
                        <Tooltip title="Edit">
                          <IconButton aria-label="Edit certificate" size="small" onClick={() => { openDialog(cert); }}>
                            <EditIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                        <Tooltip title="Delete">
                          <IconButton aria-label="Delete certificate" size="small" onClick={() => { handleDeleteClick(cert); }}>
                            <DeleteIcon fontSize="small" />
                          </IconButton>
                        </Tooltip>
                      </TableCell>
                    </TableRow>
                  );
                })
            ) : error ? null : (
              <TableRow>
                <TableCell colSpan={7}>
                  <EmptyState
                    dense
                    icon={<SecurityIcon />}
                    title="No certificates yet"
                    description="Add an SSL/TLS certificate to secure your connectors."
                  />
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </TableContainer>

      <Dialog open={dialogOpen} onClose={() => { if (!saving) handleClose(); }} maxWidth="md" fullWidth>
        <DialogTitle>{editing ? 'Edit Certificate' : 'Add Certificate'}</DialogTitle>
        <DialogContent inert={saving}>
          {dialogError && <Alert severity="error" sx={{ mb: 2 }}>{dialogError}</Alert>}
          <TextField
            autoFocus
            margin="dense"
            label="Name"
            fullWidth
            value={form.name}
            onChange={(e) => { change({ name: e.target.value }); }}
          />
          <TextField
            margin="dense"
            label="Description"
            fullWidth
            value={form.description}
            onChange={(e) => { change({ description: e.target.value }); }}
          />
          <TextField
            margin="dense"
            label="Type"
            fullWidth
            select
            value={form.type}
            onChange={(e) => { change({ type: e.target.value as CertificateType }); }}
          >
            {CERT_TYPES.map((t) => (
              <MenuItem key={t} value={t}>{t}</MenuItem>
            ))}
          </TextField>
          {detailError ? (
            <ErrorState
              title={certificateUnread ? "Couldn't load the certificate" : "Couldn't check for a newer certificate"}
              error={detailError}
              onRetry={() => void readDetail()}
              sx={{ mt: 1 }}
            />
          ) : null}
          {certificateUnread && detailError ? null : (
            <TextField
              margin="dense"
              label="Certificate PEM"
              fullWidth
              multiline
              rows={8}
              value={form.certificatePem}
              onChange={(e) => { change({ certificatePem: e.target.value }); }}
              disabled={certificateUnread}
              placeholder={certificateUnread ? 'Loading...' : '-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----'}
              sx={{ fontFamily: FONT_FAMILY_MONO }}
            />
          )}
          <TextField
            margin="dense"
            label="Private Key PEM (optional)"
            fullWidth
            multiline
            rows={6}
            value={typedKey}
            onChange={(e) => { setTypedKey(e.target.value); }}
            placeholder={'-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----'}
            helperText={editing === null ? undefined : keyStored
              ? 'A private key is stored. It is not shown here, and stays unless you paste another one.'
              : 'No private key is stored.'}
            sx={{ fontFamily: FONT_FAMILY_MONO }}
          />
          {keyStored && changes.certificatePem !== undefined && !keyGiven ? (
            <Alert severity="warning" sx={{ mt: 1 }}>
              The stored private key stays with the new certificate. If the certificate was issued for another key, paste that key too.
            </Alert>
          ) : null}
          {keyStored ? (
            <Button color="error" size="small" sx={{ mt: 1 }} onClick={() => { setConfirmRemoveKey(true); }}>
              Remove Private Key
            </Button>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button onClick={handleClose} disabled={saving}>Cancel</Button>
          <Button
            onClick={handleSave}
            variant="contained"
            disabled={!complete || !hasChanges || saving}
          >
            {editing ? 'Update' : 'Create'}
          </Button>
        </DialogActions>
      </Dialog>

      <ConfirmDialog
        open={confirmRemoveKey}
        title="Remove Private Key"
        message={`Remove the private key of "${editing?.name ?? ''}" now? It cannot be brought back. A connector that identifies itself with this certificate then fails its next deploy, also after a server restart.`}
        confirmLabel="Remove Key"
        cancelLabel="Keep Key"
        severity="error"
        isPending={updateCertificate.isPending}
        onConfirm={handleRemoveKey}
        onCancel={() => { setConfirmRemoveKey(false); }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete Certificate"
        message={`Are you sure you want to delete "${deleteTarget?.name ?? ''}"? This action cannot be undone.`}
        confirmLabel="Delete"
        severity="error"
        isPending={deleteCertificate.isPending}
        onConfirm={handleDeleteConfirm}
        onCancel={handleDeleteCancel}
      />
    </Box>
  );
}
