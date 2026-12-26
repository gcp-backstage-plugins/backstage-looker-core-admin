import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText, type ErrorText } from './format';

/**
 * Reads on mount, when `read` changes and on `reload`; the answer of an earlier read never replaces a later one.
 * What was read stays shown while it is read again.
 */
export function useLoad<T>(read: () => Promise<T>) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<ErrorText>();
  const latest = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++latest.current;
    setError(undefined);
    try {
      const value = await read();
      if (mine === latest.current) setData(() => value);
    } catch (e) {
      if (mine === latest.current) {
        setData(undefined);
        setError(errorText(e));
      }
    }
  }, [read]);
  useEffect(() => {
    reload();
  }, [reload]);
  return { data, error, reload };
}
