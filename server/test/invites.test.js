import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { Service } from '../src/service.js';

const HOUR = 3600e3;

function pair() {
  const svc = new Service(openDb(':memory:'));
  const reg = (name) => svc.q.byId.get(svc.register({ name }).id);
  const parent = reg('Rosa');
  const child = reg('Bia');
  const hoursLeft = () => {
    const [p] = svc.me(parent).following;
    return p && (p.expiresAt === null ? Infinity : Math.round((p.expiresAt - Date.now()) / HOUR));
  };
  return { svc, parent, child, hoursLeft };
}

test('código curto não encurta um acesso que ainda vale por mais tempo', () => {
  const { svc, parent, child, hoursLeft } = pair();
  svc.follow(parent, svc.createInvite(child, 72).code);
  svc.follow(parent, svc.createInvite(child, 1).code);
  assert.equal(hoursLeft(), 72);
});

test('código mais longo estende o acesso', () => {
  const { svc, parent, child, hoursLeft } = pair();
  svc.follow(parent, svc.createInvite(child, 1).code);
  svc.follow(parent, svc.createInvite(child, 72).code);
  assert.equal(hoursLeft(), 72);
  svc.follow(parent, svc.createInvite(child, null).code);
  assert.equal(hoursLeft(), Infinity);
});

test('revogar o código que dá o acesso corta mesmo se outro foi digitado depois', () => {
  const { svc, parent, child, hoursLeft } = pair();
  const permanent = svc.createInvite(child, null).code;
  svc.follow(parent, permanent);
  svc.follow(parent, svc.createInvite(child, 1).code);
  svc.revokeInvite(child, permanent);
  assert.equal(hoursLeft(), undefined);
  assert.throws(() => svc.history(parent, child.code), /não encontrada/);
});

test('revogar um código temporário não derruba quem foi aprovado sem prazo', () => {
  const { svc, parent, child, hoursLeft } = pair();
  svc.follow(parent, child.code);
  svc.answerRequest(child, parent.id, true);
  const short = svc.createInvite(child, 1).code;
  svc.follow(parent, short);
  svc.revokeInvite(child, short);
  assert.equal(hoursLeft(), Infinity);
});

test('acesso vencido não segura o prazo: pedir de novo volta a exigir aprovação', () => {
  const { svc, parent, child } = pair();
  svc.follow(parent, svc.createInvite(child, 1).code);
  svc.db.prepare('UPDATE follows SET expires_at = ?').run(Date.now() - 1);
  svc.follow(parent, child.code);
  const [p] = svc.me(parent).following;
  assert.equal(p.pending, true);
  assert.equal(p.expiresAt, null);
});
