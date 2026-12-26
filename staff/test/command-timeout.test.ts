import { expect, it, vi } from 'vitest';
import { StaffApi } from '../src/api';

it('normalizes an expired command deadline and preserves server refusals', async () => {
  const stop = new AbortController();
  const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(stop.signal);
  const command = { service: 'review', path: '/checks/next' } as const;
  try {
    const denied = new StaffApi('actor', async () => Response.json({ code: 'FORBIDDEN' }, { status: 403 }));
    await expect(denied.command(command)).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
    const slow = new StaffApi('actor', async () => { stop.abort(); throw stop.signal.reason; });
    await expect(slow.command(command)).rejects.toMatchObject({ status: 503, code: 'SERVICE_UNAVAILABLE' });
  } finally { timer.mockRestore(); }
});
