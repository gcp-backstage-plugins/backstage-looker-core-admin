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

  it('keeps what it holds when the same question fails, never for another one', async () => {
    let fail = false;
    const a = async () => {
      if (fail) throw new Error('lost');
      return 'a';
    };
    const b = async () => {
      throw new Error('lost');
    };
    const hook = renderHook(({ read }) => useLoad<string>(read), {
      initialProps: { read: a as () => Promise<string> },
    });
    await act(async () => {});
    fail = true;
    await act(async () => hook.result.current.reload());
    expect(hook.result.current.data).toBe('a');
    expect(hook.result.current.error).toBeDefined();
    expect(hook.result.current.stale).toBe(false);
    await act(async () => hook.rerender({ read: b }));
    expect(hook.result.current.data).toBeUndefined();
  });

  it('ignores the failure of an earlier read that answers after a later one', async () => {
    let refuse!: (e: Error) => void;
    const slow = new Promise<string>((_, reject) => {
      refuse = reject;
    });
    const read = jest
      .fn<Promise<string>, []>()
      .mockReturnValueOnce(slow)
      .mockResolvedValue('later');
    const hook = renderHook(() => useLoad<string>(read));
    await act(async () => hook.result.current.reload());
    await act(async () => refuse(new Error('late')));
    expect([hook.result.current.data, hook.result.current.error]).toEqual([
      'later',
      undefined,
    ]);
  });
});
