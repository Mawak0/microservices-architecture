import { afterEach, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { compressPhoto } from '../src/observer/compress';
import { originals, downloadOriginal } from '../src/observer/originals';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const source = new Blob([new Uint8Array(300_000)], { type: 'image/png' });

function camera() {
  const close = vi.fn();
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 4000, height: 3000, close })));
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage, fillRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  const jpeg = new Blob(['jpeg'], { type: 'image/jpeg' });
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(jpeg));
  return { close, drawImage, jpeg, encode };
}

it('rechecks encoded bytes and retries at a higher resolution before accepting the same QR', async () => {
  const { close, drawImage, jpeg } = camera();
  const decode = vi.fn().mockResolvedValueOnce('other').mockResolvedValueOnce('expected');
  expect(await compressPhoto(source, 'expected', decode)).toBe(jpeg);
  expect(decode.mock.calls).toEqual([[jpeg], [jpeg]]);
  expect(drawImage.mock.calls.map(args => args.slice(-2))).toEqual([[1800, 1350], [2400, 1800]]);
  expect(close).toHaveBeenCalledOnce();
});

it('preserves originals for unreadable codes, larger files, small photos and encoder failure', async () => {
  const { encode, jpeg } = camera();
  const fail = vi.fn(async () => undefined);
  expect(await compressPhoto(jpeg, 'q', fail)).toBe(jpeg);
  expect(encode).not.toHaveBeenCalled();
  expect(await compressPhoto(source, 'q', fail)).toBe(source);
  expect(fail).toHaveBeenCalledTimes(2);
  encode.mockImplementationOnce(cb => cb(new Blob([source], { type: 'image/jpeg' })));
  expect(await compressPhoto(source, 'q', fail)).toBe(source);
  encode.mockImplementationOnce(() => { throw Error('encoder'); });
  expect(await compressPhoto(source, 'q', fail)).toBe(source);
});

it('trims originals atomically across tabs, scopes access and expires old files', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  await Promise.all([1, 2, 3, 4].map(i => originals('actor', 'g', source, i)));
  expect((await originals('actor', 'g', undefined, 5)).map(x => x.id)).toEqual([4, 3, 2]);
  expect(await originals('other', 'g', undefined, 5)).toEqual([]);
  expect(await originals('actor', 'other', undefined, 5)).toEqual([]);
  await originals('other', 'g', source, 6);
  expect((await originals('actor', 'g', undefined, 7)).map(x => x.id)).toEqual([4, 3]);
  expect((await originals('other', 'g', undefined, 7)).map(x => x.id)).toEqual([5]);
  expect(await originals('actor', 'g', undefined, 8 * 86400000)).toEqual([]);
});

it('reports storage failure independently of the queued image and offers local download', async () => {
  vi.stubGlobal('indexedDB', { open() { throw new Error('quota'); } });
  await expect(originals('a', 'g', source)).rejects.toThrow('quota');
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:local', revokeObjectURL: vi.fn() });
  vi.useFakeTimers();
  try {
    downloadOriginal({ id: 2, owner: 'a', game: 'g', file: source, time: 0 });
    expect(click).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1100);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local');
  } finally { vi.useRealTimers(); }
});
