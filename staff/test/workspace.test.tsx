import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { detector } from '../src/observer/automatic';
import { useKeepAwake, usePreference } from '../src/workspace';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it('requires stable samples and suppresses a repeat even after glare', () => {
  const sample = detector();
  expect(['a', '', 'a', 'b', 'b', 'b', '', 'b', 'b', 'a', 'a'].map(value => sample(value)))
    .toEqual([false, false, false, false, true, false, false, false, false, false, true]);
});

it('keeps preference keys separate even when identifiers contain separators', () => {
  const first = renderHook(() => usePreference('a:b', 'camera'));
  act(() => first.result.current[1]('back'));
  expect(renderHook(() => usePreference('a', 'b:camera')).result.current[0]).toBe('');
  expect(renderHook(() => usePreference('a:b', 'camera')).result.current[0]).toBe('back');
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw Error('blocked'); });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('blocked'); });
  const memory = renderHook(() => usePreference('a', 'camera', 'default'));
  expect(memory.result.current[0]).toBe('default');
  act(() => memory.result.current[1]('front'));
  expect(memory.result.current[0]).toBe('front');
});

it('releases a late wake lock on pause, reacquires on focus and releases on exit', async () => {
  let grant!: (value: object) => void;
  const release = vi.fn(async () => {});
  const request = vi.fn().mockImplementationOnce(() => new Promise(resolve => { grant = resolve; }))
    .mockRejectedValueOnce(Error('battery')).mockResolvedValue({ release });
  vi.stubGlobal('navigator', { wakeLock: { request } });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  const view = renderHook(active => useKeepAwake(active), { initialProps: true });
  expect(request).toHaveBeenCalledWith('screen');
  view.rerender(false);
  grant({ release });
  await waitFor(() => expect(release).toHaveBeenCalledTimes(1));
  view.rerender(true);
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(request).toHaveBeenCalledTimes(3);
  view.unmount();
  expect(release).toHaveBeenCalledTimes(2);
});
