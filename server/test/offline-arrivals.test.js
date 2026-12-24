import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { Service } from '../src/service.js';

const MIN = 60e3;
const HOME = { lat: -25, lng: -20 };
const SCHOOL = { lat: -25.02, lng: -20 };
const ROAD = { lat: -25.01, lng: -20 };

function family(push) {
  const svc = new Service(openDb(':memory:'), undefined, push);
  const reg = (name) => svc.q.byId.get(svc.register({ name }).id);
  const rosa = reg('Rosa');
  const bia = reg('Bia');
  svc.follow(rosa, svc.createInvite(bia, null).code);
  svc.addPlace(rosa, { name: 'Casa', emoji: '🏠', ...HOME });
  svc.addPlace(rosa, { name: 'Escola', emoji: '🏫', ...SCHOOL });
  const now = Date.now();
  svc.ingest(bia, { ...HOME, ts: now - 100 * MIN });
  const news = () => svc.events(rosa).map((e) => [e.text, Math.round((now - e.ts) / MIN)]);
  return { svc, rosa, bia, now, news };
}

test('fila offline: cada chegada e saída fica com a hora em que aconteceu', () => {
  const { svc, bia, now, news } = family();
  svc.ingestBatch(bia, [
    { ...ROAD, ts: now - 80 * MIN },
    { ...SCHOOL, ts: now - 70 * MIN },
    { ...SCHOOL, ts: now - 40 * MIN },
    { ...ROAD, ts: now - 30 * MIN },
    { ...HOME, ts: now },
  ]);
  assert.deepEqual(news(), [
    ['Bia chegou em 🏠 Casa', 0],
    ['Bia saiu de 🏫 Escola', 30],
    ['Bia chegou em 🏫 Escola', 70],
    ['Bia saiu de 🏠 Casa', 80],
  ]);
});

test('ponto antigo que chega depois do atual não mexe em quem está onde', () => {
  const { svc, bia, now, news } = family();
  svc.ingest(bia, { ...HOME, ts: now });
  svc.ingestBatch(bia, [{ ...SCHOOL, ts: now - 70 * MIN }, { ...ROAD, ts: now - 60 * MIN }]);
  assert.deepEqual(news(), []);
});

test('push de chegada atrasada diz há quanto tempo foi', () => {
  const bodies = [];
  const push = { configured: true, notify: async (_t, m) => void bodies.push(m.body) };
  const { svc, rosa, bia, now } = family(push);
  svc.registerPush(rosa, { token: 'x'.repeat(30) });
  svc.ingestBatch(bia, [{ ...ROAD, ts: now - 30 * MIN }, { ...SCHOOL, ts: now }]);
  assert.deepEqual(bodies, ['Bia saiu de 🏠 Casa (há 30 min)', 'Bia chegou em 🏫 Escola']);
});
