import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, type ErrorText } from './format';

/**
 * Reads on mount, when `read` changes and on `reload`; the answer of an earlier read never replaces a later one.
 * `stale` from a `reload`, or from another `read`, until its answer: what `data` holds may not be true anymore.
 * `other`: it answers another question, and is not to be shown. A read that fails keeps what an earlier answer to the
 * same question gave, beside the error, which stays until an answer takes it away.
 */
export function useLoad<T>(read: () => Promise<T>) {
  const [data, setData] = useState<T>();
  const [answered, setAnswered] = useState<() => Promise<T>>();
  const [error, setError] = useState<ErrorText>();
  const [again, setAgain] = useState(false);
  const latest = useRef(0);
  /** The question `data` answers. */
  const holds = useRef<() => Promise<T>>();
  const load = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const value = await read();
      if (mine === latest.current) {
        holds.current = read;
        setData(() => value);
        setAnswered(() => read);
        setError(undefined);
        setAgain(false);
      }
    } catch (e) {
      if (mine === latest.current) {
        if (holds.current !== read) {
          holds.current = undefined;
          setData(undefined);
        }
        setAnswered(() => read);
        setError(errorText(e));
        setAgain(false);
      }
    }
  }, [read]);
  useEffect(() => {
    load();
  }, [load]);
  const reload = useCallback(() => {
    setAgain(true);
    return load();
  }, [load]);
  const other = answered !== undefined && answered !== read;
  return { data, error, stale: again || other, other, reload };
}
