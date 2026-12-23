// No Monaco import, so pages can provide these without loading the editor.

import { createContext, useContext } from 'react';
import { builtDataType, CODE_TEMPLATE_CONTEXT, type ScriptTestRunInput } from '@galvanigraph/core-models';

/** The data type a message is parsed as, with the settings of the transformer that name it as edited, so a test run reads the sample as the channel would deploy (#474). */
export interface MessageType {
  readonly dataType: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface OutboundTemplate extends MessageType {
  readonly content: string;
}

interface OutboundSide {
  readonly outboundTemplate: string | null;
  readonly outboundDataType: string;
  readonly outboundProperties: Readonly<Record<string, unknown>>;
}

/** The message a transformer makes, or undefined when it changes the one it gets. */
export function outboundTemplateOf(transformer: OutboundSide): OutboundTemplate | undefined {
  const dataType = builtDataType(transformer);
  return dataType === null ? undefined : { dataType, content: transformer.outboundTemplate ?? '', properties: transformer.outboundProperties };
}

/** A channel's message as it is received, and as its source hands it on. */
export interface ChannelMessages {
  readonly received: MessageType;
  readonly routed: MessageType;
}

export const ChannelMessagesContext = createContext<ChannelMessages | undefined>(undefined);
/** Around the scripts of one connector: what its transformer makes. */
export const OutboundTemplateContext = createContext<OutboundTemplate | undefined>(undefined);

export type ScriptStage = 'source' | 'destination';

export const FILTER_TRANSFORMER_SURFACE = {
  source: { destinationSet: true, templateContext: 'SOURCE_FILTER_TRANSFORMER' },
  destination: { templateContext: 'DESTINATION_FILTER_TRANSFORMER' },
} as const;

/** What the engine gives a script of that context as `msg`, and the template it starts `tmp` from. */
export function useScriptMessage(templateContext: string | undefined): { readonly msg: MessageType | undefined; readonly template: OutboundTemplate | undefined } {
  const messages = useContext(ChannelMessagesContext);
  const template = useContext(OutboundTemplateContext);
  switch (templateContext) {
    case CODE_TEMPLATE_CONTEXT.SOURCE_FILTER_TRANSFORMER: return { msg: messages?.received, template };
    case CODE_TEMPLATE_CONTEXT.DESTINATION_FILTER_TRANSFORMER: return { msg: messages?.routed, template };
    case CODE_TEMPLATE_CONTEXT.DESTINATION_DISPATCHER: return { msg: template ?? messages?.routed, template: undefined };
    case CODE_TEMPLATE_CONTEXT.CHANNEL_POSTPROCESSOR: return { msg: messages?.routed, template: undefined };
    default: return { msg: messages?.received, template: undefined };
  }
}

/** Shared by every script editor in a channel. Memory only: the sample can be PHI, so it is never written to storage. */
export interface ScriptTestSample {
  readonly channelId: string | undefined;
  readonly sample: string;
  readonly setSample: (sample: string) => void;
  /** As edited, for a source script that routes by them. One that is not saved has no number. */
  readonly destinations: NonNullable<ScriptTestRunInput['destinations']>;
  readonly mayRun: boolean;
  /** Why not, for the tooltip; empty while that is not known. */
  readonly refusal: string;
}

export const ScriptTestSampleContext = createContext<ScriptTestSample | undefined>(undefined);

export function useScriptTestSample(): ScriptTestSample | undefined {
  return useContext(ScriptTestSampleContext);
}
