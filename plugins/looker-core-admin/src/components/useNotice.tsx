import { Alert } from '@backstage/ui';
import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Says what became of an action, and takes the focus: the button that was pressed may be gone with the list read
 * again. `focus` sends it elsewhere (a heading) when there is nothing to say.
 */
export function useNotice() {
  const [said, setSaid] = useState<[string, 'success' | 'warning']>();
  const [wanted, setWanted] = useState<{ to: () => HTMLElement | null }>();
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!wanted) return undefined;
    // After the closing dialog has given the focus back.
    const timer = setTimeout(() => wanted.to()?.focus(), 50);
    return () => clearTimeout(timer);
  }, [wanted]);
  const say = useCallback(
    (what: string, tone: 'success' | 'warning' = 'success') => {
      setSaid([what, tone]);
      setWanted({ to: () => box.current });
    },
    [],
  );
  const focus = useCallback((id: string) => {
    setWanted({ to: () => document.getElementById(id) });
  }, []);
  const notice = (
    <div role="status" tabIndex={-1} ref={box}>
      {said && <Alert status={said[1]} icon title={said[0]} />}
    </div>
  );
  return { notice, say, focus };
}
