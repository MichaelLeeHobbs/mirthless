// What a replay gives is PHI: `gcTime: 0` keeps it out of the caches once nothing shows it.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { ChannelReplay, ReplayedMessageDetail, ReplayInput } from '@galvanigraph/core-models';
import { api } from '../api/client.js';
import { replayLast } from '../lib/replay.js';

export interface ChannelReplayRun {
  /** What is known so far, also after an error or a stop. */
  readonly replay: ChannelReplay | null;
  readonly isRunning: boolean;
  readonly error: Error | null;
  readonly start: (last: number) => void;
  readonly stop: () => void;
}

export function useChannelReplay(channelId: string): ChannelReplayRun {
  const [replay, setReplay] = useState<ChannelReplay | null>(null);
  const going = useRef<AbortController | null>(null);
  const { mutate, isPending, error } = useMutation({
    gcTime: 0,
    mutationFn: async ({ last, signal }: { readonly last: number; readonly signal: AbortSignal }) => {
      const ask = async (input: ReplayInput): Promise<ChannelReplay> => {
        const result = await api.post<ChannelReplay>(`/channels/${channelId}/replay`, input, signal);
        if (!result.success) throw new Error(result.error.message);
        return result.data;
      };
      try {
        await replayLast(last, ask, { onProgress: setReplay, signal });
      } catch (err) {
        if (!signal.aborted) throw err;
      }
    },
  });
  const stop = useCallback((): void => { going.current?.abort(); }, []);
  // The server ends a run that nobody waits for.
  useEffect(() => stop, [stop]);
  const start = (last: number): void => {
    going.current = new AbortController();
    setReplay(null);
    mutate({ last, signal: going.current.signal });
  };
  return { replay, isRunning: isPending, error, start, stop };
}

export function useReplayedMessage(channelId: string): ReturnType<typeof useMutation<ReplayedMessageDetail, Error, number>> {
  return useMutation({
    gcTime: 0,
    mutationFn: async (messageId: number) => {
      const result = await api.post<ReplayedMessageDetail>(`/channels/${channelId}/replay/${String(messageId)}`, {});
      if (!result.success) throw new Error(result.error.message);
      return result.data;
    },
  });
}
