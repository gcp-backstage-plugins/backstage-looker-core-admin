import { act, renderHook } from '@testing-library/react';
import { useLoad } from './useLoad';

const later = <T,>() => {
  let answer!: (value: T) => void;
  const promise = new Promise<T>(resolve => {
    answer = resolve;
  });
  return { promise, answer };
};

describe('useLoad', () => {
  it('never lets the answer of an earlier question replace a later one', async () => {
    const first = later<string>();
    const second = later<string>();
    const a = () => first.promise;
    const b = () => second.promise;
    const hook = renderHook(({ read }) => useLoad(read), {
      initialProps: { read: a },
    });
    hook.rerender({ read: b });
    await act(async () => second.answer('second'));
    await act(async () => first.answer('first'));
    expect(hook.result.current.data).toBe('second');
  });

  it('says that what it holds answers another question, or may not be true anymore', async () => {
    const a = async () => 'a';
    const slow = later<string>();
    const b = () => slow.promise;
    const hook = renderHook(({ read }) => useLoad(read), {
      initialProps: { read: a },
    });
    await act(async () => {});
    expect([hook.result.current.stale, hook.result.current.other]).toEqual([
      false,
      false,
    ]);
    hook.rerender({ read: b });
    expect([hook.result.current.stale, hook.result.current.other]).toEqual([
      true,
      true,
    ]);
    await act(async () => slow.answer('b'));
    let again!: Promise<void>;
    act(() => {
      again = hook.result.current.reload();
    });
    expect([hook.result.current.stale, hook.result.current.other]).toEqual([
      true,
      false,
    ]);
    await act(async () => again);
  });
});
