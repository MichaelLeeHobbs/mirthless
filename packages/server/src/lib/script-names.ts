// What a message calls a script of a channel.

interface NamedDestination {
  readonly id?: string | null | undefined;
  readonly metaDataId?: number | null | undefined;
  readonly name: string;
}

/** Whose filter or transformer it is: a stored one names its destination by id, one in a file by number. */
export interface StageRef {
  readonly connectorId: string | null;
  readonly metaDataId?: number | null | undefined;
}

export function destinationOf<T extends NamedDestination>(destinations: readonly T[], { connectorId, metaDataId }: StageRef): T | undefined {
  return destinations.find((d) => (connectorId === null ? d.metaDataId === metaDataId : d.id === connectorId));
}

export function isSourceStage({ connectorId, metaDataId }: StageRef): boolean {
  return connectorId === null && (metaDataId ?? null) === null;
}

export function stageName(destinations: readonly NamedDestination[], stage: StageRef): string {
  if (isSourceStage(stage)) return 'Source';
  return `Destination "${destinationOf(destinations, stage)?.name ?? stage.connectorId ?? String(stage.metaDataId)}"`;
}

/** `at`: its place in the filter, from 0. */
export function ruleName(stage: string, name: string | null, at: number): string {
  return `${stage} filter rule "${name ?? `Rule ${String(at + 1)}`}"`;
}

export function stepName(stage: string, name: string | null, at: number): string {
  return `${stage} transformer step "${name ?? `Step ${String(at + 1)}`}"`;
}

export function responseTransformerName(destination: string): string {
  return `Response transformer of destination "${destination}"`;
}

export function javascriptDestinationName(destination: string): string {
  return `Script of JavaScript destination "${destination}"`;
}

export const JAVASCRIPT_SOURCE_NAME = 'JavaScript source polling script';

export const CHANNEL_SCRIPT_NAMES: Readonly<Record<string, string>> = {
  DEPLOY: 'Channel deploy script',
  UNDEPLOY: 'Channel undeploy script',
  PREPROCESSOR: 'Channel preprocessor',
  POSTPROCESSOR: 'Channel postprocessor',
};
