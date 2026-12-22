import { useCallback, useEffect, useRef, useState } from 'react';
// eslint-disable-next-line no-restricted-syntax -- The hook the rule points to.
import { useBlocker, useNavigate, type Blocker, type NavigateOptions } from 'react-router';
import { useBeforeUnload } from './use-beforeunload.js';

interface LeaveQuestion {
  readonly asked: boolean;
  readonly stay: () => void;
  readonly leave: () => void;
  /** Goes to a page after a save that ends this one, such as a create, or to the page that the person was already leaving for. */
  readonly leaveSaved: (to: string, options?: NavigateOptions) => void;
}

/** For an editor with `dirty` edits. It asks during a save too, which can still fail; one that works answers the question (#654). */
export function useLeaveQuestion(dirty: boolean): LeaveQuestion {
  const navigate = useNavigate();
  const saved = useRef(false);
  const blocker = useBlocker(() => dirty && !saved.current);
  useBeforeUnload(dirty);

  // The page stays, with a blocker that still says `blocked`, until the next page's code has arrived. The router throws
  // when one is answered twice.
  const current = useRef<Blocker>(blocker);
  const answered = useRef<Blocker | null>(null);
  const [closed, setClosed] = useState<Blocker | null>(null);
  const answer = useCallback((how: 'proceed' | 'reset'): void => {
    const asking = current.current;
    if (asking.state !== 'blocked' || answered.current === asking) return;
    answered.current = asking;
    setClosed(asking);
    asking[how]();
  }, []);
  const stay = useCallback((): void => { answer('reset'); }, [answer]);
  const leave = useCallback((): void => { answer('proceed'); }, [answer]);

  useEffect(() => {
    current.current = blocker;
    if (!dirty) leave();
  }, [blocker, dirty, leave]);

  const leaveSaved = useCallback((to: string, options?: NavigateOptions): void => {
    saved.current = true;
    if (current.current.state === 'unblocked') void navigate(to, options); else leave();
  }, [navigate, leave]);

  return { asked: blocker.state === 'blocked' && blocker !== closed, stay, leave, leaveSaved };
}
