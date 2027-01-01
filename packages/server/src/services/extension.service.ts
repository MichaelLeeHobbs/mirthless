import { tryCatch, type Result } from 'stderr-lib';
import {
  CONNECTOR_TYPES, DATA_TYPE, EXTENSION_TYPE, isDestinationConnectorType, isSourceConnectorType,
  type ConnectorType, type DataType, type ExtensionType,
} from '@galvanigraph/core-models';
import { ServiceError } from '../lib/service-error.js';

export interface ExtensionInfo {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly type: ExtensionType;
  readonly description: string;
  readonly capabilities: readonly string[];
}

type Described = Pick<ExtensionInfo, 'name' | 'description'>;

const CONNECTORS: Readonly<Record<ConnectorType, Described>> = {
  TCP_MLLP: { name: 'TCP/MLLP', description: 'HL7v2 MLLP over TCP connector for sending and receiving HL7 messages' },
  HTTP: { name: 'HTTP', description: 'HTTP/REST connector for web service integration' },
  FILE: { name: 'File', description: 'File system connector for reading and writing files' },
  DATABASE: { name: 'Database', description: 'Database connector for SQL queries and stored procedures' },
  JAVASCRIPT: { name: 'JavaScript', description: 'JavaScript connector for custom logic' },
  CHANNEL: { name: 'Channel', description: 'Inter-channel message routing connector' },
  DICOM: { name: 'DICOM', description: 'DICOM connector for medical imaging' },
  EMAIL: { name: 'Email', description: 'Email connector for reading a mailbox over IMAP or POP3' },
  SFTP: { name: 'SFTP', description: 'SFTP connector for reading and writing files on a remote server' },
  KAFKA: { name: 'Kafka', description: 'Kafka connector for reading from and writing to topics' },
  AMQP: { name: 'AMQP (RabbitMQ)', description: 'AMQP 0-9-1 connector for brokers such as RabbitMQ' },
  SMTP: { name: 'SMTP', description: 'SMTP connector for sending email' },
  FHIR: { name: 'FHIR', description: 'FHIR REST connector for modern healthcare APIs' },
};

const DATA_TYPES: Readonly<Record<DataType, Described>> = {
  RAW: { name: 'Raw', description: 'Raw text data type with no parsing' },
  HL7V2: { name: 'HL7 v2.x', description: 'HL7 v2.x pipe-delimited message format' },
  HL7V3: { name: 'HL7 v3', description: 'HL7 v3 CDA/XML message format' },
  XML: { name: 'XML', description: 'XML data type, which scripts get as an object' },
  JSON: { name: 'JSON', description: 'JSON data type, which scripts get as an object' },
  DICOM: { name: 'DICOM', description: 'DICOM medical imaging data type' },
  DELIMITED: { name: 'Delimited', description: 'Delimited text (CSV, TSV) data type' },
  FHIR: { name: 'FHIR', description: 'FHIR R4 resource data type' },
  X12: { name: 'X12', description: 'X12 EDI data type, read and edited by path' },
};

function connectorEntry(type: ConnectorType): ExtensionInfo {
  return {
    id: type.toLowerCase().replaceAll('_', '-'),
    ...CONNECTORS[type],
    version: '1.0.0',
    type: EXTENSION_TYPE.CONNECTOR,
    capabilities: [
      ...(isSourceConnectorType(type) ? ['source'] : []),
      ...(isDestinationConnectorType(type) ? ['destination'] : []),
    ],
  };
}

function dataTypeEntry(type: DataType): ExtensionInfo {
  return {
    id: `dt-${type.toLowerCase()}`,
    ...DATA_TYPES[type],
    version: '1.0.0',
    type: EXTENSION_TYPE.DATA_TYPE,
    capabilities: ['inbound', 'outbound'],
  };
}

const BUILTIN_EXTENSIONS: readonly ExtensionInfo[] = [
  ...CONNECTOR_TYPES.map(connectorEntry),
  ...Object.values(DATA_TYPE).map(dataTypeEntry),
];

export class ExtensionService {
  static list(): readonly ExtensionInfo[] {
    return BUILTIN_EXTENSIONS;
  }

  static getById(id: string): Result<ExtensionInfo> {
    return tryCatch(() => {
      const ext = BUILTIN_EXTENSIONS.find((e) => e.id === id);
      if (!ext) {
        throw new ServiceError('NOT_FOUND', `Extension "${id}" not found`);
      }
      return ext;
    });
  }
}
