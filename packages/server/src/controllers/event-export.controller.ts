import { errorInfo } from '@galvanigraph/core-util';
import type { Request, Response } from 'express';
import { AUDIT_ACTION, type EventExportQuery } from '@galvanigraph/core-models';
import { EventExportService } from '../services/event-export.service.js';
import { mapErrorToStatus, errorResponse } from '../lib/controller-helpers.js';
import logger from '../lib/logger.js';
import { recordExportOrRefuse } from '../lib/audited-read.js';
import { csvHeaderLines, exportHeader, setCountHeaders, wrapJsonExport } from '../lib/export-header.js';
import { channelScopeOf } from '../lib/channel-scope.js';

export class EventExportController {
  static async exportEvents(req: Request, res: Response): Promise<void> {
    const query = req.query as unknown as EventExportQuery;
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const scope = await channelScopeOf(req, 'events:read');
    const result = query.format === 'csv'
      ? await EventExportService.exportAsCsv(query, scope)
      : await EventExportService.exportAsJson(query, scope);

    if (!result.ok) {
      logger.error({ ...errorInfo(result.error), format: query.format }, 'Failed to export events');
      res.status(mapErrorToStatus(result.error)).json({ success: false, error: errorResponse(result.error) });
      return;
    }

    // Events hold users' sign-in addresses: every export is recorded with its
    // reason before the file goes out, and the file's header names the record
    // (D-312). Fail-closed, like every other export, so the header always can.
    const { reason, ...filters } = query;
    const auditRecordId = await recordExportOrRefuse(req, res, {
      action: AUDIT_ACTION.EVENTS_EXPORTED, attributes: { reason, filters },
    });
    if (auditRecordId === null) return;
    const { text, matched, exported } = result.value;
    const header = { ...exportHeader(req, auditRecordId, reason), matched, exported };
    setCountHeaders(res, header);

    if (query.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="events-export-${timestamp}.csv"`);
      res.status(200).send(csvHeaderLines(header) + text);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="events-export-${timestamp}.json"`);
    res.status(200).send(wrapJsonExport(header, 'events', text));
  }
}
