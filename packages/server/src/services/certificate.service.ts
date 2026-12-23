import { X509Certificate } from 'node:crypto';
import { tryCatch, type Result } from 'stderr-lib';
import { eq, asc, lte, ilike, and, sql, type SQL } from 'drizzle-orm';
import type { CreateCertificateInput, UpdateCertificateInput, CertificateListQuery } from '@galvanigraph/core-models';
import { ServiceError } from '../lib/service-error.js';
import { uniqueConstraint } from '../lib/pg-error.js';
import { emitEvent, type AuditContext } from '../lib/event-emitter.js';
import { db, type DbTransaction } from '../lib/db.js';
import { containsPattern } from '../lib/like.js';
import { certificates } from '../db/schema/index.js';
import { refuseForAlertEmail } from './settings.service.js';

function nameTaken(name: string): ServiceError {
  return new ServiceError('ALREADY_EXISTS', `Certificate "${name}" already exists`);
}

/** Not by the fingerprint: it is of the first certificate of the text alone, and all of them are trusted. */
async function refuseAnotherCaOfAlertEmail(tx: DbTransaction, id: string, pem: string): Promise<void> {
  const [stored] = await tx.select({ pem: certificates.certificatePem }).from(certificates).where(eq(certificates.id, id)).for('update');
  if (stored?.pem.replaceAll(/\s/g, '') !== pem.replaceAll(/\s/g, '')) await refuseForAlertEmail(tx, id);
}

export interface CertificateSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly type: string;
  readonly fingerprint: string;
  readonly issuer: string;
  readonly subject: string;
  readonly notBefore: Date;
  readonly notAfter: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /**
   * Computed in SQL so the key itself is never selected: a `settings:read`
   * caller must not be able to exfiltrate private keys.
   */
  readonly hasPrivateKey: boolean;
}

export interface CertificateDetail extends CertificateSummary {
  readonly certificatePem: string;
}

/**
 * Every list-shaped query uses this, so key material never leaves the DB.
 * Built per call, not at module load, so the `sql` tag runs only at query time.
 */
function hasPrivateKeyExpr(): SQL.Aliased<boolean> {
  return sql<boolean>`(${certificates.privateKeyPem} IS NOT NULL AND length(${certificates.privateKeyPem}) > 0)`.as('hasPrivateKey');
}

interface ParsedCertInfo {
  readonly fingerprint: string;
  readonly issuer: string;
  readonly subject: string;
  readonly notBefore: Date;
  readonly notAfter: Date;
}

function parsePem(pem: string): ParsedCertInfo {
  const cert = new X509Certificate(pem);
  const rawFingerprint = cert.fingerprint256;
  return {
    fingerprint: rawFingerprint,
    issuer: cert.issuer,
    subject: cert.subject,
    notBefore: new Date(cert.validFrom),
    notAfter: new Date(cert.validTo),
  };
}

function toSummary(row: typeof certificates.$inferSelect): CertificateSummary {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    type: row.type,
    fingerprint: row.fingerprint,
    issuer: row.issuer,
    subject: row.subject,
    notBefore: row.notBefore,
    notAfter: row.notAfter,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    hasPrivateKey: row.privateKeyPem !== null && row.privateKeyPem.length > 0,
  };
}

function toDetail(row: typeof certificates.$inferSelect): CertificateDetail {
  return {
    ...toSummary(row),
    certificatePem: row.certificatePem,
  };
}

export class CertificateService {
  static async list(query?: CertificateListQuery): Promise<Result<readonly CertificateSummary[]>> {
    return tryCatch(async () => {
      const conditions: SQL[] = [];

      if (query?.type) {
        conditions.push(eq(certificates.type, query.type));
      }
      if (query?.search) {
        conditions.push(ilike(certificates.name, containsPattern(query.search)));
      }
      if (query?.expiringSoon) {
        const threshold = new Date();
        threshold.setDate(threshold.getDate() + 90);
        conditions.push(lte(certificates.notAfter, threshold));
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const baseQuery = db
        .select({
          id: certificates.id,
          name: certificates.name,
          description: certificates.description,
          type: certificates.type,
          fingerprint: certificates.fingerprint,
          issuer: certificates.issuer,
          subject: certificates.subject,
          notBefore: certificates.notBefore,
          notAfter: certificates.notAfter,
          createdAt: certificates.createdAt,
          updatedAt: certificates.updatedAt,
          hasPrivateKey: hasPrivateKeyExpr(),
        })
        .from(certificates);

      const rows = whereClause
        ? await baseQuery.where(whereClause).orderBy(asc(certificates.name))
        : await baseQuery.orderBy(asc(certificates.name));

      return rows;
    });
  }

  static async getById(id: string): Promise<Result<CertificateDetail>> {
    return tryCatch(async () => {
      const [row] = await db
        .select()
        .from(certificates)
        .where(eq(certificates.id, id));

      if (!row) {
        throw new ServiceError('NOT_FOUND', `Certificate ${id} not found`);
      }

      return toDetail(row);
    });
  }

  static async create(
    input: CreateCertificateInput,
    context?: AuditContext,
  ): Promise<Result<CertificateDetail>> {
    return tryCatch(async () => {
      const [existing] = await db
        .select({ id: certificates.id })
        .from(certificates)
        .where(eq(certificates.name, input.name));

      if (existing) {
        throw nameTaken(input.name);
      }

      let certInfo: ParsedCertInfo;
      try {
        certInfo = parsePem(input.certificatePem);
      } catch {
        throw new ServiceError('INVALID_INPUT', 'Invalid PEM certificate: unable to parse');
      }

      const [row] = await db
        .insert(certificates)
        .values({
          name: input.name,
          description: input.description ?? null,
          type: input.type,
          certificatePem: input.certificatePem,
          privateKeyPem: input.privateKeyPem ?? null,
          fingerprint: certInfo.fingerprint,
          issuer: certInfo.issuer,
          subject: certInfo.subject,
          notBefore: certInfo.notBefore,
          notAfter: certInfo.notAfter,
        })
        .returning()
        // Two requests at once can both pass the check above; the one that loses gets its answer.
        .catch((err: unknown) => { throw uniqueConstraint(err) === certificates.name.uniqueName ? nameTaken(input.name) : err; });

      emitEvent({
        level: 'INFO', name: 'SETTINGS_CHANGED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId: null,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { action: 'certificate_create', certificateName: input.name },
      });

      return toDetail(row!);
    });
  }

  static async update(
    id: string,
    input: UpdateCertificateInput,
    context?: AuditContext,
  ): Promise<Result<CertificateDetail>> {
    return tryCatch(async () => {
      const [existing] = await db
        .select()
        .from(certificates)
        .where(eq(certificates.id, id));

      if (!existing) {
        throw new ServiceError('NOT_FOUND', `Certificate ${id} not found`);
      }

      if (input.name && input.name !== existing.name) {
        const [dup] = await db
          .select({ id: certificates.id })
          .from(certificates)
          .where(eq(certificates.name, input.name));

        if (dup) {
          throw nameTaken(input.name);
        }
      }

      const updates: Record<string, unknown> = {
        updatedAt: new Date(),
      };
      if (input.name !== undefined) updates['name'] = input.name;
      if (input.description !== undefined) updates['description'] = input.description;
      if (input.type !== undefined) updates['type'] = input.type;
      if (input.privateKeyPem !== undefined) updates['privateKeyPem'] = input.privateKeyPem;

      if (input.certificatePem !== undefined) {
        let certInfo: ParsedCertInfo;
        try {
          certInfo = parsePem(input.certificatePem);
        } catch {
          throw new ServiceError('INVALID_INPUT', 'Invalid PEM certificate: unable to parse');
        }

        updates['certificatePem'] = input.certificatePem;
        updates['fingerprint'] = certInfo.fingerprint;
        updates['issuer'] = certInfo.issuer;
        updates['subject'] = certInfo.subject;
        updates['notBefore'] = certInfo.notBefore;
        updates['notAfter'] = certInfo.notAfter;
      }

      const [row] = await db
        .transaction(async (tx) => {
          if (input.certificatePem !== undefined) await refuseAnotherCaOfAlertEmail(tx, id, input.certificatePem);
          return tx.update(certificates).set(updates).where(eq(certificates.id, id)).returning();
        })
        .catch((err: unknown) => { throw input.name && uniqueConstraint(err) === certificates.name.uniqueName ? nameTaken(input.name) : err; });

      emitEvent({
        level: 'INFO', name: 'SETTINGS_CHANGED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId: null,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { action: 'certificate_update', certificateId: id },
      });

      return toDetail(row!);
    });
  }

  static async delete(id: string, context?: AuditContext): Promise<Result<void>> {
    return tryCatch(async () => {
      const [existing] = await db
        .select({ id: certificates.id })
        .from(certificates)
        .where(eq(certificates.id, id));

      if (!existing) {
        throw new ServiceError('NOT_FOUND', `Certificate ${id} not found`);
      }

      await db
        .delete(certificates)
        .where(eq(certificates.id, id));

      emitEvent({
        level: 'INFO', name: 'SETTINGS_CHANGED', outcome: 'SUCCESS',
        userId: context?.userId ?? null, channelId: null,
        serverId: null, ipAddress: context?.ipAddress ?? null,
        attributes: { action: 'certificate_delete', certificateId: id },
      });
    });
  }

  static async getExpiring(days: number): Promise<Result<readonly CertificateSummary[]>> {
    return tryCatch(async () => {
      const threshold = new Date();
      threshold.setDate(threshold.getDate() + days);

      const rows = await db
        .select({
          id: certificates.id,
          name: certificates.name,
          description: certificates.description,
          type: certificates.type,
          fingerprint: certificates.fingerprint,
          issuer: certificates.issuer,
          subject: certificates.subject,
          notBefore: certificates.notBefore,
          notAfter: certificates.notAfter,
          createdAt: certificates.createdAt,
          updatedAt: certificates.updatedAt,
          hasPrivateKey: hasPrivateKeyExpr(),
        })
        .from(certificates)
        .where(lte(certificates.notAfter, threshold))
        .orderBy(asc(certificates.notAfter));

      return rows;
    });
  }

  /**
   * Server-internal, for deploy-time and connection-test TLS resolution: the
   * one path that returns private key bytes, so it must never be wired to a route.
   */
  static async getMaterialById(
    id: string,
  ): Promise<Result<{ certificatePem: string; privateKeyPem: string | null }>> {
    return tryCatch(async () => {
      const [row] = await db
        .select({
          certificatePem: certificates.certificatePem,
          privateKeyPem: certificates.privateKeyPem,
        })
        .from(certificates)
        .where(eq(certificates.id, id));

      if (!row) {
        throw new ServiceError('NOT_FOUND', `Certificate ${id} not found`);
      }

      return { certificatePem: row.certificatePem, privateKeyPem: row.privateKeyPem };
    });
  }
}
