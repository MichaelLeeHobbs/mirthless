import { useCallback, useEffect, useRef } from 'react';
import { useBlocker, type Blocker } from 'react-router';
import { useBeforeUnload } from './use-beforeunload.js';

interface LeaveQuestion {
  readonly blocker: Blocker;
  /** Call before the page itself goes elsewhere with a form that still counts as unsaved, as after a create. */
  readonly leaveUnasked: () => void;
}

/** For an editor that leaves by itself, or stays, after a save. It asks during the save too, which can still fail (#654). */
export function useLeaveQuestion(dirty: boolean): LeaveQuestion {
  const unasked = useRef(false);
  const blocker = useBlocker(() => dirty && !unasked.current);
  useBeforeUnload(dirty);

  // Asked while a save ran, the question is answered once the save worked.
  useEffect(() => {
    if (blocker.state === 'blocked' && !dirty) blocker.proceed();
  }, [blocker, dirty]);

  const leaveUnasked = useCallback((): void => { unasked.current = true; }, []);
  return { blocker, leaveUnasked };
}
