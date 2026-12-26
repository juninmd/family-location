import { beforeEach, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => ({ online: false, calls: [] as [string, number[]][] }));
const send = (kind: string, points: { ts: number }[]) => {
  if (!sent.online) return Promise.reject(new TypeError('Failed to fetch'));
  sent.calls.push([kind, points.map((p) => p.ts)]);
  return Promise.resolve();
};
vi.mock('./api', () => ({
  ApiError: class extends Error { status = 0; },
  api: { location: (p: { ts: number }) => send('live', [p]), locationBatch: (p: { ts: number }[]) => send('batch', p) },
}));
vi.mock('./socket', () => ({ socketOpen: () => false, socketSend: vi.fn() }));

import { getState, setState } from './store';
import { publish } from './tracker';

const fix = (ts: number) => ({ lat: -25, lng: -20 + ts / 1e4, ts });

beforeEach(() => {
  sent.calls = [];
  setState({ creds: { id: 'a', secret: 'b' }, me: { ...getState().me, sharing: true } as never });
});

it('sends what was queued offline before the newest point, in order', async () => {
  sent.online = false;
  await publish(fix(1));
  await publish(fix(2));
  sent.online = true;
  await publish(fix(3));
  await publish(fix(4));
  expect(sent.calls).toEqual([['batch', [1, 2, 3]], ['live', [4]]]);
});

it('keeps sending points queued while a batch is on its way', async () => {
  sent.online = false;
  await publish(fix(5));
  sent.online = true;
  await Promise.all([publish(fix(6)), publish(fix(7))]);
  expect(sent.calls.flatMap(([, ts]) => ts)).toEqual([5, 6, 7]);
});
