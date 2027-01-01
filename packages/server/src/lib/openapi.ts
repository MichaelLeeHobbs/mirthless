import {
  MAX_ASSIGNMENTS_PER_USER, MESSAGE_EXPORT_CONTENT_MAX_MB, MESSAGE_EXPORT_MAX, MESSAGE_FILTER_TEXT_MAX, MESSAGE_PAGE_DEFAULT, MESSAGE_PAGE_MAX,
  METADATA_COLUMN_NAME_MAX, REPROCESS_ITEM_STATE, REPROCESS_JOB_MAX_ITEMS, REPROCESS_JOB_STATE, REPROCESS_MAX_DESTINATIONS, REPROCESS_MAX_IDS, REPROCESS_MAX_PER_MINUTE, SET_CHANNEL_GROUPS_MAX,
} from '@galvanigraph/core-models';

interface OpenAPISpec {
  readonly openapi: string;
  readonly info: {
    readonly title: string;
    readonly version: string;
    readonly description: string;
    readonly license: { readonly name: string; readonly url: string };
  };
  readonly servers: ReadonlyArray<{ readonly url: string; readonly description: string }>;
  readonly tags: ReadonlyArray<{ readonly name: string; readonly description: string }>;
  readonly paths: Record<string, Record<string, unknown>>;
  readonly components: {
    readonly securitySchemes: Record<string, unknown>;
    readonly schemas: Record<string, unknown>;
  };
}

/** The optional group a new channel joins (D-310). */
const NEW_CHANNEL_GROUP = {
  type: 'string', format: 'uuid',
  description: 'The channel group new channels join; needs channels:write in it. Without it: Default for a caller who can change every channel, else their only such group.',
} as const;

const STRINGS = { type: 'array', items: { type: 'string' } } as const;

const IMPORT_COUNTS = { created: { type: 'integer' }, updated: { type: 'integer' }, skipped: { type: 'integer' } } as const;

/** Of the importer's MirthConvertResult. */
const MIRTH_REPORT = {
  type: 'object',
  required: ['reports', 'general', 'channels', 'codeTemplateLibraries', 'warnings', 'holds', 'isBackup'],
  properties: {
    channels: { type: 'array', items: { type: 'object' }, description: 'The channels as they are imported, with the credentials that are in the file' },
    codeTemplateLibraries: { type: 'array', items: { type: 'object' } },
    warnings: { ...STRINGS, description: 'All there are, each naming its channel' },
    holds: { type: 'object', additionalProperties: STRINGS, description: 'Those of `reports`, by channel id' },
    isBackup: { type: 'boolean', description: 'Whether the file is a backup of a whole server' },
    general: { ...STRINGS, description: 'What belongs to no channel' },
    reports: {
      type: 'array',
      description: 'One for each channel of the file, in its order',
      items: {
        type: 'object',
        required: ['id', 'name', 'isHere', 'disabledInMirth', 'holds', 'warnings', 'drafts', 'outcome'],
        properties: {
          id: { type: 'string', format: 'uuid', description: 'Its id here. In a preview, a copy has the id of the original' },
          name: { type: 'string' },
          isHere: { type: ['boolean', 'null'], description: 'Whether a channel with the file\'s id was here before; a deleted one is not. Null from the preview route, which looks at the file alone' },
          disabledInMirth: { type: 'boolean' },
          holds: { ...STRINGS, description: 'Why it is disabled until someone decides' },
          warnings: { ...STRINGS, description: 'What differs from Mirth besides, without the name of the channel' },
          drafts: { type: 'array', items: { type: 'object', required: ['name', 'left'], properties: { name: { type: 'string' }, left: { type: 'integer', description: 'Pieces the import could not convert' } } } },
          outcome: { enum: ['created', 'updated', 'skipped', 'failed', null], description: 'Null in a preview' },
        },
      },
    },
  },
} as const;

const MIRTH_IMPORT_BODY = {
  required: true,
  content: {
    'application/json': {
      schema: {
        type: 'object',
        required: ['xml', 'collisionMode'],
        properties: {
          xml: { type: 'string', description: 'An export of a channel, several channels or a channel group, or a backup of the server, as Mirth Connect wrote it' },
          collisionMode: { type: 'string', enum: ['SKIP', 'OVERWRITE', 'RENAME'], description: 'For a channel that is here already: leave it, replace it, or import a copy under a new id' },
          dryRun: { type: 'boolean', default: false, description: 'Import nothing, and answer what an import would make' },
          groupId: NEW_CHANNEL_GROUP,
        },
      },
    },
  },
} as const;

function successResponse(description: string, dataSchema: Record<string, unknown>): Record<string, unknown> {
  return {
    description,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          required: ['success', 'data'],
          properties: {
            success: { type: 'boolean', enum: [true] },
            data: dataSchema,
          },
        },
      },
    },
  };
}

function openApiErrorResponse(description: string): Record<string, unknown> {
  return {
    description,
    content: {
      'application/json': {
        schema: { $ref: '#/components/schemas/ErrorResponse' },
      },
    },
  };
}

const bearerSecurity = [{ bearerAuth: [] }];

const RECENT_CHECK = 'Not authenticated, or REAUTH_REQUIRED: the person did not confirm who they are in the last 5 minutes (POST /auth/reauthenticate)';

const noContent: Record<string, unknown> = { description: 'No content' };

const messageFilterParameters = [
  { name: 'status', in: 'query', schema: { type: 'array', items: { type: 'string' } }, description: 'The status of any connector, repeated for more than one' },
  { name: 'receivedFrom', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'Received at or after' },
  { name: 'receivedTo', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'Received at or before' },
  { name: 'metaDataId', in: 'query', schema: { type: 'integer' }, description: 'The connector: 0 is the source' },
  { name: 'messageId', in: 'query', schema: { type: 'integer' }, description: 'Message ID' },
  { name: 'contentSearch', in: 'query', schema: { type: 'string', maxLength: MESSAGE_FILTER_TEXT_MAX }, description: 'A text in the stored content' },
  { name: 'metaDataColumn', in: 'query', schema: { type: 'string', maxLength: METADATA_COLUMN_NAME_MAX }, description: 'A custom metadata column that the message has' },
  { name: 'metaDataValue', in: 'query', schema: { type: 'string', maxLength: MESSAGE_FILTER_TEXT_MAX }, description: 'The value of metaDataColumn' },
];

const reprocessSelection = {
  filter: {
    type: 'object', additionalProperties: false,
    description: 'The filters of the message list. Give this or messageIds.',
    properties: Object.fromEntries(messageFilterParameters.map(({ name, schema, description }) => [name, { ...schema, description }])),
  },
  messageIds: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: REPROCESS_MAX_IDS },
  destinations: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: REPROCESS_MAX_DESTINATIONS, description: 'Send to these destinations only, each from its queue. Without it, each message goes through the channel again as a new message.' },
  again: { type: 'boolean', default: false, description: 'Also the messages that were reprocessed before, or that a named destination has or may have' },
};

const reprocessConfirmed = {
  type: 'object', additionalProperties: false, required: ['throughId', 'list', 'deployment'],
  description: 'What the preview answered, sent back as it is',
  properties: { throughId: { type: 'integer' }, list: { type: 'string' }, deployment: { type: 'string' } },
};

const reprocessErrors = {
  '401': openApiErrorResponse('Not authenticated'),
  '403': openApiErrorResponse('Without messages:reprocess and messages:read on the channel'),
};

const jsonBody = (properties: Record<string, unknown>, required: readonly string[] = []): Record<string, unknown> => ({
  required: true,
  content: { 'application/json': { schema: { type: 'object', additionalProperties: false, required, properties } } },
});

const channelParameter = { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };
const jobParameter = { name: 'jobId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } };

const reprocessPaths: Record<string, Record<string, unknown>> = {
  '/channels/{id}/reprocess-jobs/preview': {
    post: {
      tags: ['Messages'],
      summary: 'Say what a reprocess job would do, and do nothing',
      operationId: 'reprocessPreview',
      security: bearerSecurity,
      parameters: [channelParameter],
      requestBody: jsonBody(reprocessSelection),
      responses: {
        '200': successResponse('What the job would do', { $ref: '#/components/schemas/ReprocessPreview' }),
        '400': openApiErrorResponse(`The filter is not valid, or it matches more than ${String(REPROCESS_JOB_MAX_ITEMS)} messages`),
        ...reprocessErrors,
        '409': openApiErrorResponse('The channel is not deployed and started, or a named destination cannot send alone'),
      },
    },
  },
  '/channels/{id}/reprocess-jobs': {
    post: {
      tags: ['Messages'],
      summary: 'Start the reprocess job that a preview showed',
      operationId: 'reprocessStart',
      security: bearerSecurity,
      parameters: [channelParameter],
      requestBody: jsonBody({
        ...reprocessSelection,
        ratePerMinute: { type: 'integer', minimum: 1, maximum: REPROCESS_MAX_PER_MINUTE },
        confirmed: reprocessConfirmed,
      }, ['ratePerMinute', 'confirmed']),
      responses: {
        '201': successResponse('The job runs', { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, items: { type: 'integer' } } }),
        '400': openApiErrorResponse('The request is not valid, or no message is left to reprocess'),
        ...reprocessErrors,
        '409': openApiErrorResponse('A job runs on the channel, or the messages or the deployment are not those of the preview any more. Nothing was started'),
      },
    },
  },
  '/channels/{id}/reprocess-jobs/latest': {
    get: {
      tags: ['Messages'],
      summary: 'Get the last reprocess job of a channel, or null',
      operationId: 'reprocessLatest',
      security: bearerSecurity,
      parameters: [channelParameter],
      responses: { '200': successResponse('The job, or null', { oneOf: [{ $ref: '#/components/schemas/ReprocessJob' }, { type: 'null' }] }), ...reprocessErrors },
    },
  },
  '/channels/{id}/reprocess-jobs/{jobId}/items': {
    get: {
      tags: ['Messages'],
      summary: 'List the messages of a reprocess job, in the order it takes them',
      operationId: 'reprocessItems',
      security: bearerSecurity,
      parameters: [
        channelParameter, jobParameter,
        { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1, default: 1 } },
        { name: 'state', in: 'query', schema: { type: 'string', enum: Object.values(REPROCESS_ITEM_STATE) } },
      ],
      responses: {
        '200': successResponse('A page of messages', {
          type: 'object',
          properties: {
            total: { type: 'integer' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  messageId: { type: 'integer' },
                  metaDataId: { type: ['integer', 'null'], description: 'The destination, or null for a whole message' },
                  state: { type: 'string', enum: Object.values(REPROCESS_ITEM_STATE) },
                  newMessageId: { type: ['integer', 'null'] },
                  reason: { type: ['string', 'null'], description: 'Why it failed' },
                },
              },
            },
          },
        }),
        ...reprocessErrors,
        '404': openApiErrorResponse('Job not found'),
      },
    },
  },
  '/channels/{id}/reprocess-jobs/{jobId}/cancel': {
    post: {
      tags: ['Messages'],
      summary: 'Cancel a reprocess job. What it has begun is finished, and what is on a queue is sent',
      operationId: 'reprocessCancel',
      security: bearerSecurity,
      parameters: [channelParameter, jobParameter],
      responses: {
        '200': successResponse('The job takes no more messages', { type: 'null' }),
        ...reprocessErrors,
        '404': openApiErrorResponse('Job not found'),
        '409': openApiErrorResponse('The job has ended already'),
      },
    },
  },
};

export function generateOpenAPISpec(): OpenAPISpec {
  return {
    openapi: '3.1.0',
    info: {
      title: 'GalvaniGraph API',
      version: '0.1.0',
      description: 'Healthcare integration engine API — message routing and transformation for HL7v2, FHIR, DICOM, and more.',
      license: { name: 'MIT', url: 'https://opensource.org/licenses/MIT' },
    },
    servers: [
      { url: '/api/v1', description: 'API v1' },
    ],
    tags: [
      { name: 'Auth', description: 'Authentication and session management' },
      { name: 'Channels', description: 'Channel CRUD operations' },
      { name: 'Deployment', description: 'Channel deployment and lifecycle control' },
      { name: 'Messages', description: 'Message search and detail retrieval' },
      { name: 'Users', description: 'User management' },
      { name: 'Health', description: 'Health check endpoints' },
      { name: 'Events', description: 'System event log' },
      { name: 'Settings', description: 'Server settings management' },
    ],
    paths: {
      '/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Login with username and password',
          operationId: 'authLogin',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['username', 'password'],
                  properties: {
                    username: { type: 'string', minLength: 1 },
                    password: { type: 'string', minLength: 1 },
                  },
                },
              },
            },
          },
          responses: {
            '200': successResponse('Login successful', {
              type: 'object',
              properties: {
                accessToken: { type: 'string' },
                user: { $ref: '#/components/schemas/User' },
              },
            }),
            '401': openApiErrorResponse('The sign-in is refused. The answer is the same for an unknown username, a wrong password and an account that is locked or disabled; the audit log has the reason'),
            '429': openApiErrorResponse('Too many login attempts from this address'),
            '503': openApiErrorResponse('The sign-in could not be checked; try again'),
          },
        },
      },
      '/auth/refresh': {
        post: {
          tags: ['Auth'],
          summary: 'Refresh access token using refresh cookie',
          operationId: 'authRefresh',
          responses: {
            '200': successResponse('Token refreshed, with the user and their current permissions', {
              type: 'object',
              properties: {
                accessToken: { type: 'string' },
                user: { $ref: '#/components/schemas/User' },
              },
            }),
            '401': openApiErrorResponse('Invalid or expired refresh token; the refresh cookie is cleared'),
            '503': openApiErrorResponse('UNAVAILABLE: the session could not be read; the refresh cookie is kept, so try again'),
          },
        },
      },
      '/auth/reauthenticate': {
        get: {
          tags: ['Auth'],
          summary: 'In which ways you can confirm who you are',
          operationId: 'authIdentityProofs',
          security: bearerSecurity,
          responses: {
            '200': successResponse('Whether you have a password, and the text of the single sign-on button if your account is linked', {
              type: 'object',
              properties: { password: { type: 'boolean' }, singleSignOn: { type: ['object', 'null'], properties: { label: { type: 'string' } } } },
            }),
            '401': openApiErrorResponse('Not authenticated'),
          },
        },
        post: {
          tags: ['Auth'],
          summary: 'Confirm who you are with your password',
          description: 'A change that gives someone access answers 401 REAUTH_REQUIRED when the session\'s person last did this, signed in with their password or confirmed at the provider (POST /auth/oidc/check), more than 5 minutes ago. Send the change again afterwards, without renewing the token.',
          operationId: 'authReauthenticate',
          security: bearerSecurity,
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { type: 'object', required: ['password'], properties: { password: { type: 'string', minLength: 1 } } } } },
          },
          responses: {
            '204': noContent,
            '400': openApiErrorResponse('Wrong password, which counts towards the lock of the account'),
            '409': openApiErrorResponse('Your account has no password'),
            '401': openApiErrorResponse('Not authenticated, or the session ended meanwhile'),
            '403': openApiErrorResponse('Signed in with an API key, which has no session'),
            '423': openApiErrorResponse('The account is locked'),
          },
        },
      },
      '/auth/methods': {
        get: {
          tags: ['Auth'],
          summary: 'Which ways to sign in there are, beside the password',
          operationId: 'authMethods',
          responses: {
            '200': successResponse('The text of the single sign-on button, or null while it is off', {
              type: 'object',
              properties: { singleSignOn: { type: ['object', 'null'], properties: { label: { type: 'string' } } } },
            }),
          },
        },
      },
      '/auth/oidc/start': {
        post: {
          tags: ['Auth'],
          summary: 'Start a single sign-on in this browser',
          description: 'Sets a cookie of 10 minutes that the end of the sign-in needs, and answers with the address of the provider for the browser to go to. The provider sends the browser to /auth/oidc/callback, which redirects to the console.',
          operationId: 'authOidcStart',
          responses: {
            '200': successResponse('Where the browser goes', { type: 'object', properties: { url: { type: 'string', format: 'uri' } } }),
            '404': openApiErrorResponse('Single sign-on is off'),
            '429': openApiErrorResponse('Too many sign-ins from this address'),
            '503': openApiErrorResponse('The provider does not answer'),
          },
        },
      },
      '/auth/oidc/check': {
        post: {
          tags: ['Auth'],
          summary: 'Start to confirm who you are at the single sign-on provider',
          description: 'For a browser, in a window of its own. The provider sends it to /auth/oidc/callback, which marks your session and goes on to /identity-checked with the id of the check and the outcome: confirmed, or another one that says why not.',
          operationId: 'authOidcCheck',
          security: bearerSecurity,
          responses: {
            '200': successResponse('Where the window goes, and the id that comes back with the outcome', { type: 'object', properties: { url: { type: 'string', format: 'uri' }, id: { type: 'string' } } }),
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('An API key, which cannot show that a person is there'),
            '404': openApiErrorResponse('Single sign-on is off'),
            '409': openApiErrorResponse('Your account is not linked at the provider'),
            '429': openApiErrorResponse('Too many sign-ins from this address'),
            '503': openApiErrorResponse('The provider does not answer'),
          },
        },
      },
      '/auth/logout': {
        post: {
          tags: ['Auth'],
          summary: 'Logout and invalidate session',
          operationId: 'authLogout',
          security: bearerSecurity,
          responses: {
            '200': successResponse('The session has ended', { type: 'object', properties: { message: { type: 'string' } } }),
            '401': openApiErrorResponse('Not authenticated, or a refresh replaced the session: sign out with its new token'),
            '403': openApiErrorResponse('Signed in with an API key, which has no session'),
            '503': openApiErrorResponse('The session could not be ended and may still work'),
          },
        },
      },

      '/channels': {
        get: {
          tags: ['Channels'],
          summary: 'List all channels',
          operationId: 'channelList',
          security: bearerSecurity,
          parameters: [
            { name: 'enabled', in: 'query', schema: { type: 'boolean' }, description: 'Filter by enabled state' },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 }, description: 'Page size' },
            { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 }, description: 'Page offset' },
          ],
          responses: {
            '200': successResponse('Channel list', {
              type: 'object',
              properties: {
                channels: { type: 'array', items: { $ref: '#/components/schemas/Channel' } },
                total: { type: 'integer' },
              },
            }),
            '401': openApiErrorResponse('Not authenticated'),
          },
        },
        post: {
          tags: ['Channels'],
          summary: 'Create a new channel',
          operationId: 'channelCreate',
          security: bearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreateChannel' },
              },
            },
          },
          responses: {
            '201': successResponse('Channel created', { $ref: '#/components/schemas/Channel' }),
            '400': openApiErrorResponse('Validation error'),
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('Insufficient permissions'),
          },
        },
      },
      '/channels/{id}': {
        get: {
          tags: ['Channels'],
          summary: 'Get channel by ID',
          operationId: 'channelGetById',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': successResponse('Channel details', { $ref: '#/components/schemas/Channel' }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
          },
        },
        put: {
          tags: ['Channels'],
          summary: 'Update a channel',
          operationId: 'channelUpdate',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/UpdateChannel' },
              },
            },
          },
          responses: {
            '200': successResponse('Channel updated', { $ref: '#/components/schemas/Channel' }),
            '400': openApiErrorResponse('Validation error'),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
          },
        },
        delete: {
          tags: ['Channels'],
          summary: 'Delete a channel',
          operationId: 'channelDelete',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '204': noContent,
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
          },
        },
      },
      '/channels/{id}/clone': {
        post: {
          tags: ['Channels'],
          summary: 'Clone a channel',
          operationId: 'channelClone',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: {
                    name: { type: 'string', minLength: 1, maxLength: 255 },
                    groupId: NEW_CHANNEL_GROUP,
                  },
                },
              },
            },
          },
          responses: {
            '201': successResponse('Channel cloned', { $ref: '#/components/schemas/Channel' }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Source channel not found'),
          },
        },
      },
      '/channels/{id}/enabled': {
        patch: {
          tags: ['Channels'],
          summary: 'Set channel enabled state',
          operationId: 'channelSetEnabled',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['enabled'],
                  properties: {
                    enabled: { type: 'boolean' },
                  },
                },
              },
            },
          },
          responses: {
            '200': successResponse('Channel enabled state updated', { $ref: '#/components/schemas/Channel' }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
          },
        },
      },
      '/channels/{id}/groups': {
        put: {
          tags: ['Channels'],
          summary: 'Set the groups a channel belongs to',
          description: 'Replaces every group membership the channel has with the listed groups, in one transaction. An empty list takes the channel out of every group. Needs channels:write.',
          operationId: 'channelSetGroups',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['groupIds'],
                  properties: {
                    groupIds: { type: 'array', uniqueItems: true, maxItems: SET_CHANNEL_GROUPS_MAX, items: { type: 'string', format: 'uuid' } },
                  },
                },
              },
            },
          },
          responses: {
            '200': successResponse('Channel groups set', {
              type: 'object',
              properties: {
                channelId: { type: 'string', format: 'uuid' },
                groupIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
              },
            }),
            '400': openApiErrorResponse('Validation error'),
            '401': openApiErrorResponse(RECENT_CHECK),
            '403': openApiErrorResponse('Missing channels:write'),
            '404': openApiErrorResponse('Channel or group not found'),
          },
        },
      },
      '/channels/import/mirth': {
        post: {
          tags: ['Channels'],
          summary: 'Import channels from Mirth Connect XML',
          operationId: 'channelImportMirth',
          security: bearerSecurity,
          requestBody: MIRTH_IMPORT_BODY,
          responses: {
            '200': successResponse('What was imported, and what a person has to know of each channel', {
              type: 'object',
              required: ['convertResult', 'importResult', 'codeTemplates'],
              properties: {
                convertResult: MIRTH_REPORT,
                importResult: { type: 'object', properties: { ...IMPORT_COUNTS, errors: STRINGS, notices: STRINGS } },
                codeTemplates: { type: 'object', properties: IMPORT_COUNTS },
              },
            }),
            '400': openApiErrorResponse('Invalid Mirth XML, or an import the server refused'),
            '500': openApiErrorResponse('The import failed for a reason that is not in the file'),
            '401': openApiErrorResponse('Not authenticated'),
          },
        },
      },
      '/channels/import/mirth/preview': {
        post: {
          tags: ['Channels'],
          summary: 'Preview an import from Mirth Connect XML',
          description: 'For a caller who may read channels but not write them. It looks at the file alone: unlike the import with dryRun, it does not use the choices or say which channels are here.',
          operationId: 'channelPreviewMirth',
          security: bearerSecurity,
          requestBody: MIRTH_IMPORT_BODY,
          responses: {
            '200': successResponse('What an import would make', MIRTH_REPORT),
            '400': openApiErrorResponse('Invalid Mirth XML'),
            '401': openApiErrorResponse('Not authenticated'),
          },
        },
      },

      '/channels/{id}/deploy': {
        post: {
          tags: ['Deployment'],
          summary: 'Deploy a channel',
          operationId: 'channelDeploy',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': successResponse('Channel deployed', { type: 'object', properties: { state: { type: 'string' } } }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
            '409': openApiErrorResponse('Channel already deployed'),
          },
        },
      },
      '/channels/{id}/undeploy': {
        post: {
          tags: ['Deployment'],
          summary: 'Undeploy a channel',
          operationId: 'channelUndeploy',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': successResponse('Channel undeployed', { type: 'object', properties: { state: { type: 'string' } } }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
          },
        },
      },
      '/channels/{id}/start': {
        post: {
          tags: ['Deployment'],
          summary: 'Start a deployed channel',
          operationId: 'channelStart',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': successResponse('Channel started', { type: 'object', properties: { state: { type: 'string' } } }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
            '409': openApiErrorResponse('Channel not deployed'),
          },
        },
      },
      '/channels/{id}/stop': {
        post: {
          tags: ['Deployment'],
          summary: 'Stop a running channel',
          operationId: 'channelStop',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': successResponse('Channel stopped', { type: 'object', properties: { state: { type: 'string' } } }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
          },
        },
      },
      '/channels/{id}/pause': {
        post: {
          tags: ['Deployment'],
          summary: 'Pause a running channel',
          operationId: 'channelPause',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': successResponse('Channel paused', { type: 'object', properties: { state: { type: 'string' } } }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
          },
        },
      },
      '/channels/{id}/halt': {
        post: {
          tags: ['Deployment'],
          summary: 'Halt a channel immediately',
          operationId: 'channelHalt',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': successResponse('Channel halted', { type: 'object', properties: { state: { type: 'string' } } }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
          },
        },
      },
      '/channels/{id}/resume': {
        post: {
          tags: ['Deployment'],
          summary: 'Resume a paused channel',
          operationId: 'channelResume',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': successResponse('Channel resumed', { type: 'object', properties: { state: { type: 'string' } } }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
          },
        },
      },
      '/channels/status': {
        get: {
          tags: ['Deployment'],
          summary: 'Get deployment status of all channels',
          operationId: 'channelStatusAll',
          security: bearerSecurity,
          responses: {
            '200': successResponse('All channel statuses', {
              type: 'array',
              items: { $ref: '#/components/schemas/ChannelStatus' },
            }),
            '401': openApiErrorResponse('Not authenticated'),
          },
        },
      },
      '/channels/{id}/status': {
        get: {
          tags: ['Deployment'],
          summary: 'Get deployment status of a specific channel',
          operationId: 'channelStatusById',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': successResponse('Channel status', { $ref: '#/components/schemas/ChannelStatus' }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
          },
        },
      },

      '/channels/{id}/messages': {
        get: {
          tags: ['Messages'],
          summary: 'Search messages for a channel',
          operationId: 'messageSearch',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            ...messageFilterParameters,
            { name: 'limit', in: 'query', schema: { type: 'integer', default: MESSAGE_PAGE_DEFAULT, maximum: MESSAGE_PAGE_MAX }, description: 'Page size' },
            { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 }, description: 'Page offset' },
            { name: 'sort', in: 'query', schema: { type: 'string', enum: ['receivedAt', 'messageId'], default: 'receivedAt' }, description: 'What the list is ordered by' },
            { name: 'sortMetaDataColumn', in: 'query', schema: { type: 'string', maxLength: METADATA_COLUMN_NAME_MAX }, description: 'A custom metadata column to order by, in the place of sort; messages without a value come last' },
            { name: 'sortDir', in: 'query', schema: { type: 'string', enum: ['asc', 'desc'], default: 'desc' }, description: 'The direction of the order' },
          ],
          responses: {
            '200': successResponse('Message search results', {
              type: 'object',
              properties: {
                items: { type: 'array', items: { $ref: '#/components/schemas/Message' } },
                total: { type: 'integer' },
              },
            }),
            '400': openApiErrorResponse('A filter is not valid, or a metaDataValue has no metaDataColumn'),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Channel not found'),
          },
        },
      },
      '/channels/{id}/messages/export': {
        get: {
          tags: ['Messages'],
          summary: 'Export the messages that a search with the same filters lists; an unknown parameter is refused',
          operationId: 'messageExport',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'reason', in: 'query', required: true, schema: { type: 'string' }, description: 'Recorded in the audit log and in the file' },
            { name: 'format', in: 'query', schema: { type: 'string', enum: ['csv', 'json'], default: 'csv' } },
            ...messageFilterParameters,
            { name: 'includeContent', in: 'query', schema: { type: 'boolean', default: false }, description: `Add the received content and the attachments, at most ${String(MESSAGE_EXPORT_CONTENT_MAX_MB)} MB of them` },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: MESSAGE_EXPORT_MAX, maximum: MESSAGE_EXPORT_MAX }, description: 'The newest so many messages' },
          ],
          responses: {
            '200': { description: 'The file. Its header says how many messages matched and how many it holds: X-Export-Matched, X-Export-Count and X-Export-Truncated say the same.' },
            '400': openApiErrorResponse('A filter is not valid or not known, or the content is too large'),
            '401': openApiErrorResponse('Not authenticated'),
          },
        },
      },
      '/channels/{id}/messages/{msgId}': {
        get: {
          tags: ['Messages'],
          summary: 'Get message detail',
          operationId: 'messageGetDetail',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'msgId', in: 'path', required: true, schema: { type: 'integer' } },
          ],
          responses: {
            '200': successResponse('Message detail', { $ref: '#/components/schemas/MessageDetail' }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Message not found'),
          },
        },
        delete: {
          tags: ['Messages'],
          summary: 'Delete a message',
          operationId: 'messageDelete',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'msgId', in: 'path', required: true, schema: { type: 'integer' } },
          ],
          responses: {
            '204': noContent,
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Message not found'),
          },
        },
      },
      ...reprocessPaths,

      '/users': {
        get: {
          tags: ['Users'],
          summary: 'List all users',
          operationId: 'userList',
          security: bearerSecurity,
          responses: {
            '200': successResponse('User list', {
              type: 'array',
              items: { $ref: '#/components/schemas/User' },
            }),
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('Insufficient permissions'),
          },
        },
        post: {
          tags: ['Users'],
          summary: 'Create a new user',
          operationId: 'userCreate',
          security: bearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreateUser' },
              },
            },
          },
          responses: {
            '201': successResponse('User created', { $ref: '#/components/schemas/User' }),
            '400': openApiErrorResponse('Validation error'),
            '401': openApiErrorResponse(RECENT_CHECK),
            '403': openApiErrorResponse('Insufficient permissions'),
            '409': openApiErrorResponse('The username or email address is taken, or the link cannot be made'),
          },
        },
      },
      '/users/{id}': {
        get: {
          tags: ['Users'],
          summary: 'Get user by ID',
          operationId: 'userGetById',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': successResponse('User details', { $ref: '#/components/schemas/User' }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('User not found'),
          },
        },
        put: {
          tags: ['Users'],
          summary: 'Update a user',
          operationId: 'userUpdate',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/UpdateUser' },
              },
            },
          },
          responses: {
            '200': successResponse('User updated', { $ref: '#/components/schemas/User' }),
            '400': openApiErrorResponse('Validation error, or disabling your own account, or changing your own role'),
            '401': openApiErrorResponse(RECENT_CHECK),
            '404': openApiErrorResponse('User not found'),
          },
        },
        delete: {
          tags: ['Users'],
          summary: 'Delete a user',
          operationId: 'userDelete',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '204': noContent,
            '400': openApiErrorResponse('Validation error, or your own account'),
            '401': openApiErrorResponse(RECENT_CHECK),
            '404': openApiErrorResponse('User not found'),
          },
        },
      },
      '/users/{id}/password': {
        post: {
          tags: ['Users'],
          summary: 'Reset another user\'s password',
          operationId: 'userChangePassword',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['newPassword'],
                  properties: {
                    newPassword: { type: 'string', minLength: 8 },
                  },
                },
              },
            },
          },
          responses: {
            '204': noContent,
            '400': openApiErrorResponse('Validation error, or your own account'),
            '401': openApiErrorResponse(RECENT_CHECK),
            '403': openApiErrorResponse('Insufficient permissions'),
          },
        },
      },
      '/users/{id}/assignments': {
        get: {
          tags: ['Users'],
          summary: "List a user's assignments, live and expired",
          operationId: 'userListAssignments',
          security: bearerSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: {
            '200': successResponse('Assignments', { type: 'array', items: { $ref: '#/components/schemas/Assignment' } }),
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('Missing users:read'),
            '404': openApiErrorResponse('User not found'),
          },
        },
        put: {
          tags: ['Users'],
          summary: "Replace a user's assignments",
          description: 'Each assignment gives a role on every channel (groupIds null) or on a set of channel groups, with an optional expiry and reason. Needs users:write, and every permission of each role over its scope. A role holding a permission limited to all-channel assignments cannot be given on groups; the Default group cannot be a scope; nobody changes their own access.',
          operationId: 'userSetAssignments',
          security: bearerSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['assignments'],
                  properties: {
                    assignments: {
                      type: 'array', maxItems: MAX_ASSIGNMENTS_PER_USER,
                      items: {
                        type: 'object',
                        required: ['roleId', 'groupIds'],
                        properties: {
                          roleId: { type: 'string', format: 'uuid' },
                          groupIds: { type: ['array', 'null'], items: { type: 'string', format: 'uuid' }, description: 'null: every channel' },
                          expiresAt: { type: ['string', 'null'], format: 'date-time' },
                          reason: { type: ['string', 'null'], maxLength: 500 },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': successResponse('Assignments after the change', { type: 'array', items: { $ref: '#/components/schemas/Assignment' } }),
            '400': openApiErrorResponse('A scope the role cannot have, the Default group, or an expiry in the past'),
            '401': openApiErrorResponse(RECENT_CHECK),
            '403': openApiErrorResponse('Your own access, a user you cannot manage, or a role you do not hold over the scope'),
            '404': openApiErrorResponse('User, role or group not found'),
            '409': openApiErrorResponse('Would leave no lasting admin'),
          },
        },
      },
      '/users/{id}/identities': {
        get: {
          tags: ['Users'],
          summary: 'List who may sign in as a user by single sign-on',
          operationId: 'userIdentityList',
          security: bearerSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: {
            '200': successResponse('The links of the user, and the issuer a new one would be made at', { type: 'object', properties: { issuer: { type: 'string', nullable: true, description: 'Null while single sign-on is off' }, links: { type: 'array', items: { $ref: '#/components/schemas/LinkedIdentity' } } } }),
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('Insufficient permissions'),
            '404': openApiErrorResponse('User not found'),
          },
        },
        post: {
          tags: ['Users'],
          summary: 'Link a user to a person at the single sign-on provider',
          operationId: 'userIdentityLink',
          security: bearerSecurity,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['issuer', 'subject'], properties: { issuer: { type: 'string', maxLength: 500, description: 'The issuer that single sign-on is set to' }, subject: { type: 'string', minLength: 1, maxLength: 255, description: 'The object ID of the user at Microsoft Entra ID, the sub claim at other providers' } } } } } },
          responses: {
            '204': noContent,
            '400': openApiErrorResponse('Your own account'),
            '401': openApiErrorResponse('Not authenticated, or REAUTH_REQUIRED: confirm who you are and send it again'),
            '403': openApiErrorResponse('Insufficient permissions, or signed in with an API key'),
            '404': openApiErrorResponse('User not found'),
            '409': openApiErrorResponse('The ID is linked to another account, the user has a link at this provider, or single sign-on is not set up or is set to another issuer'),
          },
        },
      },
      '/users/{id}/identities/{identityId}': {
        delete: {
          tags: ['Users'],
          summary: 'Remove a single sign-on link and end the sessions of the user',
          operationId: 'userIdentityUnlink',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'identityId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '204': noContent,
            '400': openApiErrorResponse('Your own account'),
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('Insufficient permissions'),
            '404': openApiErrorResponse('No such user or link'),
          },
        },
      },
      '/users/{id}/unlock': {
        post: {
          tags: ['Users'],
          summary: 'Unlock a locked user account',
          operationId: 'userUnlock',
          security: bearerSecurity,
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
          ],
          responses: {
            '200': successResponse('User unlocked', { $ref: '#/components/schemas/User' }),
            '400': openApiErrorResponse('Your own account'),
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('Insufficient permissions'),
            '404': openApiErrorResponse('User not found'),
          },
        },
      },

      '/health': {
        get: {
          tags: ['Health'],
          summary: 'Full health check (database, memory, engine)',
          operationId: 'healthFull',
          responses: {
            '200': {
              description: 'System healthy, or `degraded` because a startup step failed',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/HealthStatus' },
                },
              },
            },
            '503': {
              description: 'Database unreachable (`degraded`)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/HealthStatus' },
                },
              },
            },
          },
        },
      },
      '/health/live': {
        get: {
          tags: ['Health'],
          summary: 'Liveness probe',
          operationId: 'healthLive',
          responses: {
            '200': {
              description: 'Server is alive',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: { status: { type: 'string', enum: ['ok'] } },
                  },
                },
              },
            },
          },
        },
      },
      '/health/ready': {
        get: {
          tags: ['Health'],
          summary: 'Readiness probe (checks database and startup steps)',
          operationId: 'healthReady',
          responses: {
            '200': {
              description: 'Server is ready. `degraded` when a startup step failed; `startup.failedSteps` names it',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      status: { type: 'string', enum: ['ok', 'degraded'] },
                      database: {
                        type: 'object',
                        properties: { connected: { type: 'boolean' } },
                      },
                      startup: {
                        type: 'object',
                        properties: { failedSteps: { type: 'array', items: { type: 'string', enum: ['queue', 'pruner-scheduler', 'channel-redeploy', 'audit-partitions', 'expired-records'] } } },
                      },
                    },
                  },
                },
              },
            },
            '503': {
              description: 'Server not ready (database unreachable)',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      status: { type: 'string', enum: ['unavailable'] },
                      database: {
                        type: 'object',
                        properties: { connected: { type: 'boolean' } },
                      },
                      startup: {
                        type: 'object',
                        properties: { failedSteps: { type: 'array', items: { type: 'string' } } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },

      '/events': {
        get: {
          tags: ['Events'],
          summary: 'List events with filtering',
          operationId: 'eventList',
          security: bearerSecurity,
          parameters: [
            { name: 'level', in: 'query', schema: { type: 'string' }, description: 'Filter by event level' },
            { name: 'name', in: 'query', schema: { type: 'string' }, description: 'Filter by event name' },
            { name: 'startDate', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'Start of date range' },
            { name: 'endDate', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'End of date range' },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 50 }, description: 'Page size' },
            { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 }, description: 'Page offset' },
          ],
          responses: {
            '200': successResponse('Event list', {
              type: 'object',
              properties: {
                events: { type: 'array', items: { $ref: '#/components/schemas/Event' } },
                total: { type: 'integer' },
              },
            }),
            '401': openApiErrorResponse('Not authenticated'),
          },
        },
        delete: {
          tags: ['Events'],
          summary: 'Purge events',
          operationId: 'eventPurge',
          security: bearerSecurity,
          parameters: [
            { name: 'before', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'Purge events before this date' },
          ],
          responses: {
            '200': successResponse('Events purged', {
              type: 'object',
              properties: { deleted: { type: 'integer' } },
            }),
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('Insufficient permissions'),
          },
        },
      },
      '/events/export': {
        get: {
          tags: ['Events'],
          summary: 'Export events as CSV or JSON',
          operationId: 'eventExport',
          security: bearerSecurity,
          parameters: [
            { name: 'format', in: 'query', schema: { type: 'string', enum: ['csv', 'json'] }, description: 'Export format' },
            { name: 'startDate', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'Start of date range' },
            { name: 'endDate', in: 'query', schema: { type: 'string', format: 'date-time' }, description: 'End of date range' },
            { name: 'maxRows', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50000, default: 10000 }, description: 'How many events the file holds at most, the newest' },
            { name: 'reason', in: 'query', required: true, schema: { type: 'string', minLength: 3, maxLength: 500 }, description: 'Why the export is taken (one line). Recorded in the audit log and written into the file.' },
          ],
          responses: {
            '200': {
              description: 'Exported events. A CSV starts with "# " header lines; JSON wraps the rows. Both name the audit record and the reason (D-318), and how many events matched and how many the file holds, as X-Export-Matched, X-Export-Count and X-Export-Truncated do.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      export: { type: 'object', description: 'server, exportedBy, exportedAt, auditRecordId, reason, matched, exported' },
                      events: { type: 'array', items: { $ref: '#/components/schemas/Event' } },
                    },
                  },
                },
                'text/csv': { schema: { type: 'string' } },
              },
            },
            '400': openApiErrorResponse('Missing or invalid reason'),
            '401': openApiErrorResponse('Not authenticated'),
            '503': openApiErrorResponse('AUDIT_UNAVAILABLE: the export could not be recorded, so nothing was exported'),
          },
        },
      },

      '/single-sign-on': {
        get: {
          tags: ['Settings'],
          summary: 'Read the settings of single sign-on, without the client secret',
          operationId: 'singleSignOnGet',
          security: bearerSecurity,
          responses: {
            '200': successResponse('The settings', { $ref: '#/components/schemas/SingleSignOn' }),
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('Insufficient permissions'),
          },
        },
        put: {
          tags: ['Settings'],
          summary: 'Change the settings of single sign-on',
          description: 'The server asks the provider before it saves. Without clientSecret the stored one stays, for the same issuer only.',
          operationId: 'singleSignOnSet',
          security: bearerSecurity,
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/SingleSignOnInput' } } } },
          responses: {
            '200': successResponse('The settings as saved', { $ref: '#/components/schemas/SingleSignOn' }),
            '400': openApiErrorResponse('Not a provider that can be used, or something it needs is missing'),
            '401': openApiErrorResponse('Not authenticated, or REAUTH_REQUIRED: confirm who you are and send it again'),
            '403': openApiErrorResponse('Insufficient permissions, or signed in with an API key'),
            '503': openApiErrorResponse('The provider did not answer; nothing was saved'),
          },
        },
      },
      '/settings': {
        get: {
          tags: ['Settings'],
          summary: 'List all settings',
          operationId: 'settingList',
          security: bearerSecurity,
          parameters: [
            { name: 'category', in: 'query', schema: { type: 'string' }, description: 'Filter by category' },
          ],
          responses: {
            '200': successResponse('Settings list', {
              type: 'array',
              items: { $ref: '#/components/schemas/Setting' },
            }),
            '401': openApiErrorResponse('Not authenticated'),
          },
        },
      },
      '/settings/bulk': {
        put: {
          tags: ['Settings'],
          summary: 'Bulk upsert settings',
          operationId: 'settingBulkUpsert',
          security: bearerSecurity,
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['settings'],
                  properties: { settings: { type: 'array', items: { $ref: '#/components/schemas/UpsertSetting' } } },
                },
              },
            },
          },
          responses: {
            '200': successResponse('Settings updated', {
              type: 'array',
              items: { $ref: '#/components/schemas/Setting' },
            }),
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('Insufficient permissions'),
            '409': openApiErrorResponse('A setting was changed since the revision sent. The message names it, and nothing was saved'),
          },
        },
      },
      '/settings/{key}': {
        get: {
          tags: ['Settings'],
          summary: 'Get a setting by key',
          operationId: 'settingGetByKey',
          security: bearerSecurity,
          parameters: [
            { name: 'key', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '200': successResponse('Setting value', { $ref: '#/components/schemas/Setting' }),
            '401': openApiErrorResponse('Not authenticated'),
            '404': openApiErrorResponse('Setting not found'),
          },
        },
        put: {
          tags: ['Settings'],
          summary: 'Create or update a setting',
          operationId: 'settingUpsert',
          security: bearerSecurity,
          parameters: [
            { name: 'key', in: 'path', required: true, schema: { type: 'string' } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/UpsertSetting' },
              },
            },
          },
          responses: {
            '200': successResponse('Setting saved', { $ref: '#/components/schemas/Setting' }),
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('Insufficient permissions'),
            '409': openApiErrorResponse('A setting was changed since the revision sent. The message names it, and nothing was saved'),
          },
        },
        delete: {
          tags: ['Settings'],
          summary: 'Delete a setting',
          operationId: 'settingDelete',
          security: bearerSecurity,
          parameters: [
            { name: 'key', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: {
            '204': noContent,
            '401': openApiErrorResponse('Not authenticated'),
            '403': openApiErrorResponse('Insufficient permissions'),
          },
        },
      },
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'JWT access token from /auth/login, or an API key. A credential that is refused answers 401 (403 for a disabled account or a password that must be changed). When the server cannot read the credential, any route answers 503 UNAVAILABLE: the credential may be good, so keep it and try again.',
        },
      },
      schemas: {
        ErrorResponse: {
          type: 'object',
          required: ['success', 'error'],
          properties: {
            success: { type: 'boolean', enum: [false] },
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', description: 'Machine-readable error code' },
                message: { type: 'string', description: 'Human-readable error message' },
                details: { description: 'Additional error context' },
              },
            },
          },
        },
        User: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            username: { type: 'string' },
            email: { type: 'string', format: 'email' },
            role: { type: 'string', description: 'The names of the roles the user holds, joined' },
            roles: { type: 'array', items: { type: 'string' }, description: 'The names of the roles the user holds' },
            enabled: { type: 'boolean' },
            hasPassword: { type: 'boolean', description: 'False for someone who signs in with single sign-on only' },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        LinkedIdentity: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            issuer: { type: 'string', format: 'uri' },
            subject: { type: 'string' },
            linkedBy: { type: ['string', 'null'], description: 'The username of who made the link' },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        SingleSignOn: {
          type: 'object',
          properties: {
            enabled: { type: 'boolean' },
            label: { type: 'string' },
            issuer: { type: 'string', description: 'Empty before it is set up' },
            clientId: { type: 'string' },
            allowedDomains: { type: 'array', items: { type: 'string' } },
            askEachTime: { type: 'boolean' },
            hasClientSecret: { type: 'boolean' },
            redirectUri: { type: 'string', format: 'uri', description: 'To be registered at the provider' },
          },
        },
        SingleSignOnInput: {
          type: 'object',
          required: ['enabled', 'label', 'issuer', 'clientId', 'allowedDomains', 'askEachTime'],
          properties: {
            enabled: { type: 'boolean' },
            label: { type: 'string', minLength: 1, maxLength: 60, description: 'The text of the button on the sign-in page' },
            issuer: { type: 'string', maxLength: 500 },
            clientId: { type: 'string', maxLength: 255 },
            clientSecret: { type: 'string', maxLength: 1000 },
            allowedDomains: { type: 'array', maxItems: 50, items: { type: 'string' }, description: 'Empty for no limit' },
            askEachTime: { type: 'boolean', description: 'Whether the provider asks for the sign-in also of someone it still knows' },
          },
        },
        CreateUser: {
          type: 'object',
          required: ['username', 'email'],
          description: 'With a password or a link, and not both',
          properties: {
            username: { type: 'string', minLength: 1, maxLength: 100 },
            password: { type: 'string', minLength: 8 },
            link: {
              type: 'object', required: ['issuer', 'subject'], description: 'For someone who signs in with single sign-on only',
              properties: { issuer: { type: 'string', format: 'uri' }, subject: { type: 'string', maxLength: 255 } },
            },
            email: { type: 'string', format: 'email' },
            role: { type: 'string', description: 'The name of a role; the user gets one all-channel assignment of it' },
            firstName: { type: 'string' },
            lastName: { type: 'string' },
          },
        },
        UpdateUser: {
          type: 'object',
          properties: {
            email: { type: 'string', format: 'email' },
            role: { type: 'string', description: 'The name of a role; the user gets one all-channel assignment of it' },
            enabled: { type: 'boolean' },
            firstName: { type: 'string' },
            lastName: { type: 'string' },
          },
        },
        Channel: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            description: { type: 'string' },
            enabled: { type: 'boolean' },
            revision: { type: 'integer' },
            sourceConnectorType: { type: 'string' },
            sourceConnectorProperties: { type: 'object' },
            destinations: { type: 'array', items: { type: 'object' } },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
          },
        },
        CreateChannel: {
          type: 'object',
          required: ['name', 'inboundDataType', 'outboundDataType', 'sourceConnectorType', 'sourceConnectorProperties'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 255 },
            description: { type: 'string' },
            inboundDataType: { type: 'string' },
            outboundDataType: { type: 'string' },
            sourceConnectorType: { type: 'string' },
            sourceConnectorProperties: { type: 'object' },
            destinations: { type: 'array', items: { type: 'object' } },
            groupId: NEW_CHANNEL_GROUP,
          },
        },
        Assignment: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            roleId: { type: 'string', format: 'uuid' },
            roleName: { type: 'string' },
            groupIds: { type: ['array', 'null'], items: { type: 'string', format: 'uuid' }, description: 'null: every channel' },
            expiresAt: { type: ['string', 'null'], format: 'date-time' },
            reason: { type: ['string', 'null'] },
            live: { type: 'boolean', description: 'Not yet expired' },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        UpdateChannel: {
          type: 'object',
          description: 'What is left out stays as it is. A list is replaced as a whole',
          required: ['revision'],
          properties: {
            name: { type: 'string', minLength: 1, maxLength: 255 },
            description: { type: 'string' },
            enabled: { type: 'boolean' },
            revision: { type: 'integer', description: 'Required for optimistic locking' },
            sourceConnectorType: { type: 'string' },
            sourceConnectorProperties: { type: 'object' },
            destinations: { type: 'array', items: { type: 'object' } },
          },
        },
        ChannelStatus: {
          type: 'object',
          properties: {
            channelId: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            state: { type: 'string', enum: ['UNDEPLOYED', 'STARTED', 'PAUSED', 'STOPPED'] },
            deployedRevision: { type: 'integer' },
          },
        },
        Message: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            channelId: { type: 'string', format: 'uuid' },
            status: { type: 'string' },
            receivedDate: { type: 'string', format: 'date-time' },
          },
        },
        MessageDetail: {
          type: 'object',
          properties: {
            messageId: { type: 'integer' },
            correlationId: { type: 'string' },
            receivedAt: { type: 'string', format: 'date-time' },
            processed: { type: 'boolean' },
            processedAt: { type: ['string', 'null'], format: 'date-time' },
            serverId: { type: ['string', 'null'] },
            lineage: {
              type: 'object',
              properties: {
                original: {
                  type: ['object', 'null'],
                  description: 'The message that this one was reprocessed from, as it was first received, or null',
                  properties: { messageId: { type: 'integer' }, stored: { type: 'boolean' } },
                },
                later: { type: 'array', items: { type: 'integer' }, description: 'The messages made from the same original after this one, the oldest first' },
                moreLater: { type: 'boolean', description: 'There are more than later lists' },
              },
            },
            connectors: { type: 'array', items: { type: 'object' } },
          },
        },
        ReprocessPreview: {
          type: 'object',
          properties: {
            items: { type: 'integer', description: 'What the job would do: a message, or with destinations a message for each of them' },
            messages: { type: 'integer' },
            receivedFrom: { type: ['string', 'null'], format: 'date-time' },
            receivedTo: { type: ['string', 'null'], format: 'date-time' },
            destinations: {
              type: 'array',
              items: { type: 'object', properties: { metaDataId: { type: 'integer' }, name: { type: 'string' }, delivered: { type: 'integer', description: 'How many of the messages it has already, or may have, and would get again' } } },
            },
            leftOut: { type: 'object', additionalProperties: { type: 'integer' }, description: 'How many messages match and are not in the job, by reason' },
            confirmed: reprocessConfirmed,
          },
        },
        ReprocessJob: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            state: { type: 'string', enum: Object.values(REPROCESS_JOB_STATE) },
            endReason: { type: ['string', 'null'], description: 'Why it ended by itself before its last message' },
            startedBy: { type: ['string', 'null'] },
            startedAt: { type: 'string', format: 'date-time' },
            endedAt: { type: ['string', 'null'], format: 'date-time' },
            destinations: { type: ['array', 'null'], items: { type: 'integer' } },
            ratePerMinute: { type: 'integer' },
            total: { type: 'integer' },
            done: { type: 'integer' },
            failed: { type: 'integer' },
            ended: { type: 'object', properties: { error: { type: 'integer' }, underWay: { type: 'integer' } }, description: 'Of the messages it made or queued: those with an error, and those not at an end' },
            waitsFor: { type: ['string', 'null'], description: 'The state of the channel that the job waits for to change, or null' },
          },
        },
        Event: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            name: { type: 'string' },
            level: { type: 'string' },
            message: { type: 'string' },
            userId: { type: 'string', format: 'uuid' },
            createdAt: { type: 'string', format: 'date-time' },
          },
        },
        Setting: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            value: { type: 'string' },
            category: { type: 'string' },
            revision: { type: 'integer', description: 'Raised by every change' },
          },
        },
        UpsertSetting: {
          type: 'object',
          description: 'What is left out of a stored setting stays as it is',
          required: ['key', 'value'],
          properties: {
            key: { type: 'string' },
            value: { type: ['string', 'null'] },
            type: { type: 'string', enum: ['string', 'number', 'boolean', 'json', 'password'], description: 'string for a new setting that has none' },
            description: { type: ['string', 'null'] },
            category: { type: 'string', description: 'general for a new setting that has none' },
            revision: { type: 'integer', minimum: 0, description: 'The one the setting was read at, 0 when it was not stored. Left out, the value is written over whatever is stored' },
          },
        },
        HealthStatus: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['ok', 'degraded', 'unavailable'] },
            database: { type: 'object', properties: { connected: { type: 'boolean' } } },
            memory: { type: 'object', properties: { heapUsedMB: { type: 'number' }, heapTotalMB: { type: 'number' } } },
            engine: { type: 'object', properties: { deployedChannels: { type: 'integer' } } },
            startup: {
              type: 'object',
              description: 'Startup steps that failed (queue, pruner-scheduler, channel-redeploy, audit-partitions, expired-records). Any failure makes the status degraded.',
              properties: {
                failed: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: { step: { type: 'string' }, errMsg: { type: 'string' }, failedAt: { type: 'string', format: 'date-time' } },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}
