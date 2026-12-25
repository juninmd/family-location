import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runBackup } from '../src/backup.js';
import { openDb } from '../src/db.js';
import { createPush } from '../src/push.js';
import { HttpError, Service } from '../src/service.js';
import { networkKey } from '../src/util.js';

function setup(push) {
  const published = [];
  const online = new Set();
  const hub = { publish: (id, m) => published.push([id, m]), isOnline: (id) => online.has(id) };
  const db = openDb(':memory:');
  const svc = new Service(db, hub, push);
  const reg = (name) => {
    const r = svc.register({ name });
    return { ...r, ...svc.q.byId.get(r.id) , code: r.code };
  };
  const events = (id) => published.filter(([to, m]) => to === id && m.t === 'event').map(([, m]) => m.event);
  return { svc, db, reg, published, online, events };
}
const raw = (d) => ({ ...d });

// Code follows now require approval; tests that need live tracking accept it.
const followApproved = (svc, follower, target) => {
  svc.follow(follower, target.code);
  svc.answerRequest(target, follower.id, true);
};

test('aprovação: pedido pendente, aprovar libera a posição', () => {
  const { svc, reg, events } = setup();
  const a = reg('Junin');
  const b = reg('Maria');
  svc.updateProfile(b, { approval: true });
  svc.ingest(b, { lat: -20.5, lng: -47.4 });
  const p = svc.follow(a, b.code);
  assert.equal(p.pending, true);
  assert.equal(p.pos, null);
  assert.equal(svc.me(b).requests.length, 1);
  assert.match(events(b.id)[0].text, /quer acompanhar/);
  assert.equal(svc.me(b).watchers.length, 0);
  svc.answerRequest(b, a.id, true);
  const f = svc.me(a).following[0];
  assert.equal(f.pending, false);
  assert.equal(f.pos.lat, -20.5);
  assert.match(events(a.id).at(-1).text, /aceitou/);
});

test('aprovação: recusar remove o pedido', () => {
  const { svc, reg } = setup();
  const a = reg('A');
  const b = reg('B');
  svc.updateProfile(b, { approval: true });
  svc.follow(a, b.code);
  svc.answerRequest(b, a.id, false);
  assert.equal(svc.me(a).following.length, 0);
  assert.throws(() => svc.answerRequest(b, a.id, true), HttpError);
});

test('convite temporário: dá acesso até expirar e dispensa aprovação', () => {
  const { svc, db, reg } = setup();
  const a = reg('A');
  const b = reg('B');
  svc.updateProfile(b, { approval: true });
  const inv = svc.createInvite(b, 1);
  assert.notEqual(inv.code, b.code);
  const p = svc.follow(a, inv.code);
  assert.equal(p.pending, false);
  assert.equal(p.code, b.code);
  assert.ok(p.expiresAt > Date.now());
  // expira
  db.prepare('UPDATE follows SET expires_at = ?').run(Date.now() - 1000);
  assert.equal(svc.me(a).following.length, 0);
  db.prepare('UPDATE invites SET expires_at = ?').run(Date.now() - 1000);
  assert.throws(() => svc.follow(a, inv.code), /Nenhum aparelho/);
});

test('lote offline grava histórico em ordem e atualiza a posição mais recente', () => {
  const { svc, reg } = setup();
  const a = reg('A');
  const b = reg('B');
  followApproved(svc, a, b);
  const now = Date.now();
  const pts = [3, 2, 1].map((m, i) => ({ lat: -20.5 + i * 0.001, lng: -47.4, ts: now - m * 60_000 }));
  const r = svc.ingestBatch(b, pts);
  assert.equal(r.stored, 3);
  const hist = svc.history(a, b.code, 1);
  assert.equal(hist.length, 3);
  assert.ok(hist[0].ts < hist[2].ts);
  assert.equal(svc.me(a).following[0].pos.lat, -20.498);
  assert.throws(() => svc.ingestBatch(b, []), HttpError);
});

test('lote offline antigo não vira posição atual nem alerta', () => {
  const { svc, reg, events } = setup();
  const a = reg('A');
  const b = reg('B');
  followApproved(svc, a, b);
  svc.setFollowMeta(a, b.code, { speedLimit: 80 });
  const now = Date.now();
  const at = (hours) => ({ lat: -20.5 - hours / 1000, lng: -47.4, speed: 30, battery: 0.1, ts: now - hours * 3600e3 });

  // Fila guardada há 80 h (fora do histórico de 72 h): nada é gravado.
  assert.equal(svc.ingestBatch(b, [at(81), at(80)]).stored, 0);
  assert.equal(svc.me(a).following[0].pos, null);

  // Fila de ~50-60 h: entra no histórico com o horário real.
  assert.equal(svc.ingestBatch(b, [at(80), at(60), at(50)]).stored, 2);
  assert.equal(svc.me(a).following[0].pos.ts, at(50).ts);
  assert.deepEqual(svc.history(a, b.code, 72).map((p) => p.ts), [at(60).ts, at(50).ts]);
  assert.equal(svc.history(a, b.code, 24).length, 0);
  assert.deepEqual(events(a.id).filter((e) => e.type === 'speed' || e.type === 'lowbat'), []);

  // O próximo ponto ao vivo volta a mandar (e a alertar).
  svc.ingest(b, at(0));
  assert.equal(svc.me(a).following[0].pos.lat, -20.5);
  assert.deepEqual(events(a.id).map((e) => e.type).slice(-2), ['lowbat', 'speed']);
});

test('bateria baixa avisa uma vez; volta a avisar só depois de recarregar', () => {
  const { svc, reg, events } = setup();
  const a = reg('A');
  const b = reg('B');
  followApproved(svc, a, b);
  const t = Date.now();
  svc.ingest(b, { lat: 1, lng: 1, battery: 0.5, ts: t - 40_000 });
  svc.ingest(b, { lat: 1, lng: 1, battery: 0.19, ts: t - 30_000 });
  svc.ingest(b, { lat: 1, lng: 1, battery: 0.15, ts: t - 20_000 });
  assert.equal(events(a.id).filter((e) => e.type === 'lowbat').length, 1);
  svc.ingest(b, { lat: 1, lng: 1, battery: 0.9, charging: true, ts: t - 10_000 });
  svc.ingest(b, { lat: 1, lng: 1, battery: 0.1, ts: t });
  assert.equal(events(a.id).filter((e) => e.type === 'lowbat').length, 2);
});

test('alerta de velocidade respeita o limite e o intervalo', () => {
  const { svc, reg, events } = setup();
  const a = reg('A');
  const b = reg('B');
  followApproved(svc, a, b);
  svc.setFollowMeta(a, b.code, { speedLimit: 80, group: 'Família' });
  const f = svc.me(a).following[0];
  assert.equal(f.speedLimit, 80);
  assert.equal(f.group, 'Família');
  const t = Date.now();
  svc.ingest(b, { lat: 1, lng: 1, speed: 20, ts: t - 30_000 }); // 72 km/h
  svc.ingest(b, { lat: 1, lng: 1, speed: 25, ts: t - 20_000 }); // 90 km/h
  svc.ingest(b, { lat: 1, lng: 1, speed: 30, ts: t - 10_000 }); // 108 km/h (dentro do cooldown)
  const ev = events(a.id).filter((e) => e.type === 'speed');
  assert.equal(ev.length, 1);
  assert.match(ev[0].text, /90 km\/h/);
});

test('relatório calcula distância, velocidade máxima e paradas', () => {
  const { svc, reg } = setup();
  const a = reg('A');
  const now = Date.now();
  const ins = (min, lat, speed) => svc.q.insertPos.run(a.id, now - min * 60_000, lat, -47.4, 5, speed, 0, 0, 0.5, 0);
  // parado 10 min, depois anda ~1,1 km em 2 min (≈33 km/h)
  ins(30, -20.5, 0);
  ins(25, -20.5, 0);
  ins(20, -20.5, 0);
  ins(2, -20.5, 0);
  ins(1, -20.505, 10);
  ins(0, -20.51, 10);
  const r = svc.report(a, a.code, 1);
  assert.equal(r.points, 6);
  assert.ok(r.distanceKm >= 1 && r.distanceKm <= 1.3, `distância ${r.distanceKm}`);
  assert.equal(r.maxKmh, 36);
  assert.equal(r.stops, 1);
  assert.ok(r.longestStopMin >= 25);
});

test('estado de chegada/saída persiste entre reinícios', () => {
  const { svc, db, reg, events } = setup();
  const a = reg('A');
  const b = reg('B');
  followApproved(svc, a, b);
  svc.addPlace(a, { name: 'Casa', lat: 0, lng: 0, radius: 100 });
  svc.ingest(b, { lat: 0, lng: 0, ts: Date.now() - 20_000 }); // dentro (1ª leitura: sem evento)
  const svc2 = new Service(db, { publish: (id, m) => m.t === 'event' && events2.push(m.event), isOnline: () => false });
  const events2 = [];
  svc2.ingest(b, { lat: 0.5, lng: 0.5, ts: Date.now() - 10_000 }); // saiu
  assert.equal(events(a.id).filter((e) => e.type !== 'approved').length, 0);
  assert.equal(events2.length, 1);
  assert.match(events2[0].text, /saiu de/);
});

test('GPS impreciso não gera saída e chegada falsas; saída de verdade avisa', () => {
  const { svc, reg, events } = setup();
  const a = reg('A');
  const b = reg('B');
  followApproved(svc, a, b);
  svc.addPlace(a, { name: 'Casa', lat: 0, lng: 0, radius: 100 });
  let ts = Date.now() - 10 * 60_000;
  const M = 1 / 111_195; // 1 metro em graus de latitude
  const fix = (metros, acc) => svc.ingest(b, { lat: metros * M, lng: 0, acc, ts: (ts += 60_000) });
  const alerts = () => events(a.id).map((e) => e.type).filter((t) => t === 'arrive' || t === 'leave');

  fix(5, 12); // em casa
  fix(650, 1200); // perdeu o GPS: posição da antena, com ±1200 m
  fix(8, 15);
  fix(125, 10); // na borda: a precisão varia, a pessoa não
  fix(125, 40);
  fix(125, 10);
  assert.deepEqual(alerts(), []);

  fix(400, 12); // saiu mesmo
  fix(3000, 1200);
  fix(10, 12); // voltou
  assert.deepEqual(alerts(), ['leave', 'arrive']);
});

test('push: só dispara com app fechado (SOS sempre) e remove tokens inválidos', async () => {
  const calls = [];
  const push = { configured: true, notify: async (tokens, p) => (calls.push([tokens, p]), ['t'.repeat(30)]) };
  const { svc, reg, online } = setup(push);
  const a = reg('A');
  const b = reg('B');
  followApproved(svc, a, b);
  svc.registerPush(a, { token: 't'.repeat(30), platform: 'android' });
  svc.checkin(b, { message: 'Cheguei' });
  assert.equal(calls.length, 1);
  assert.match(calls[0][1].body, /Cheguei/);
  online.add(a.id);
  svc.checkin(b, { message: 'Oi' });
  assert.equal(calls.length, 1); // app aberto: sem push
  svc.sos(b, {});
  assert.equal(calls.length, 2); // SOS sempre
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(svc.q.tokensOf.all(a.id).length, 0); // token inválido removido
});

test('FCM: assina JWT, pede token e envia mensagem', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const sa = { project_id: 'proj', client_email: 'x@proj.iam.gserviceaccount.com', private_key: privateKey };
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push([url, init]);
    if (url.includes('oauth2')) return { ok: true, json: async () => ({ access_token: 'AT', expires_in: 3600 }) };
    return { ok: true, status: JSON.parse(init.body).message.token === 'bad' ? 404 : 200 };
  };
  const push = createPush({ env: { FCM_SERVICE_ACCOUNT_JSON: Buffer.from(JSON.stringify(sa)).toString('base64') }, fetchImpl });
  assert.equal(push.configured, true);
  const invalid = await push.notify([{ token: 'ok' }, { token: 'bad' }], { title: 'T', body: 'B', urgent: true });
  assert.deepEqual(invalid, ['bad']);
  assert.equal(seen.filter(([u]) => u.includes('oauth2')).length, 1);
  const msg = JSON.parse(seen.find(([u]) => u.includes('messages:send'))[1].body).message;
  assert.equal(msg.android.priority, 'HIGH');
  assert.equal(createPush({ env: {} }).configured, false);
});

test('backup online gera cópia e mantém só as mais recentes', async () => {
  const db = openDb(':memory:');
  db.exec("INSERT INTO devices (id, code, secret_hash, name, created_at) VALUES ('x','AAAA-BBBB','h','n',1)");
  const dir = mkdtempSync(join(tmpdir(), 'perto-bk-'));
  const f = await runBackup(db, dir, 1);
  assert.ok(f.endsWith('.sqlite'));
  assert.equal(readdirSync(dir).length, 1);
  void raw;
});

test('código permanente extra: sem validade, nome próprio, revogar remove quem entrou por ele', () => {
  const { svc, reg } = setup();
  const a = reg('A');
  const b = reg('B');
  const c = reg('C');
  svc.updateProfile(b, { approval: true });
  const inv = svc.createInvite(b, null, 'Para a vó');
  assert.equal(inv.expiresAt, null);
  assert.equal(inv.label, 'Para a vó');
  assert.notEqual(inv.code, b.code);
  const p = svc.follow(a, inv.code);
  assert.equal(p.pending, false);
  assert.equal(p.expiresAt, null);
  svc.follow(c, b.code); // pelo código principal: pendente (aprovação ligada)
  assert.equal(svc.me(b).invites[0].expiresAt, null);
  assert.equal(svc.me(b).watchers.length, 1);
  svc.revokeInvite(b, inv.code);
  assert.equal(svc.me(a).following.length, 0);
  assert.throws(() => svc.follow(a, inv.code), /Nenhum aparelho/);
  assert.equal(svc.me(b).requests.length, 1); // o pedido do código principal continua
});

test('descoberta na mesma rede: opt-in, só mesma rede e sempre exige aprovação', () => {
  const { svc, reg, events, published } = setup();
  const a = reg('Junin');
  const b = reg('Maria');
  const x = reg('Estranho');
  assert.deepEqual(svc.discover(a, 'v4:1.2.3.4'), []); // ninguém mais visível
  const seenByA = svc.discover(b, 'v4:1.2.3.4'); // Maria fica visível
  assert.equal(seenByA.length, 1);
  assert.equal(seenByA[0].name, 'Junin');
  assert.ok(published.some(([id, m]) => id === a.id && m.t === 'nearby'));
  svc.discover(x, 'v4:9.9.9.9'); // outra rede
  const peers = svc.discover(a, 'v4:1.2.3.4');
  assert.deepEqual(peers.map((p) => p.name), ['Maria']);
  assert.equal(peers[0].ref.length > 6, true);
  assert.ok(!('code' in peers[0]) && !('id' in peers[0])); // nada de código/identificador exposto
  assert.throws(() => svc.requestViaDiscovery(a, 'v4:9.9.9.9', peers[0].ref), HttpError); // rede errada
  const person = svc.requestViaDiscovery(a, 'v4:1.2.3.4', peers[0].ref);
  assert.equal(person.pending, true); // aprovação obrigatória mesmo com approval=false
  assert.equal(person.pos, null);
  assert.match(events(b.id).at(-1).text, /mesmo Wi.Fi/);
  assert.equal(svc.discover(a, 'v4:1.2.3.4')[0].requested, true);
  svc.answerRequest(b, a.id, true);
  assert.equal(svc.me(a).following[0].pending, false);
  svc.stopDiscovering(b);
  assert.deepEqual(svc.discover(x, 'v4:1.2.3.4', false), []);
});

test('networkKey agrupa IPv4 e usa o prefixo /64 no IPv6', () => {
  assert.equal(networkKey('::ffff:200.1.2.3'), 'v4:200.1.2.3');
  assert.equal(networkKey('2804:14d:5c81:1::10'), networkKey('2804:14d:5c81:1:aaaa:bbbb:cccc:dddd'));
  assert.notEqual(networkKey('2804:14d:5c81:1::10'), networkKey('2804:14d:5c81:2::10'));
  assert.equal(networkKey(''), null);
});

test('push: 400 de payload não apaga token; só token inválido/404 e falha de rede não perde os demais', async () => {
  const sa = { private_key: generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey, client_email: 'a@b.c', project_id: 'p' };
  const errBody = (message) => ({ ok: false, status: 400, json: async () => ({ error: { status: 'INVALID_ARGUMENT', message } }) });
  const fetchImpl = async (url, init) => {
    if (url.includes('oauth2')) return { ok: true, json: async () => ({ access_token: 'AT', expires_in: 3600 }) };
    const t = JSON.parse(init.body).message.token;
    if (t === 'payload') return errBody('Invalid value at message.data');
    if (t === 'stale') return errBody('The registration token is not a valid FCM registration token');
    if (t === 'net') throw new Error('socket hang up');
    if (t === 'gone') return { ok: false, status: 404 };
    return { ok: true, status: 200 };
  };
  const push = createPush({ env: { FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(sa) }, fetchImpl });
  const invalid = await push.notify(['ok', 'payload', 'stale', 'net', 'gone'].map((token) => ({ token })), { title: 'T', body: 'B' });
  assert.deepEqual(invalid.sort(), ['gone', 'stale']);
});

test('histórico longo: o limite corta os pontos mais antigos, não os mais recentes', () => {
  const { svc, reg } = setup();
  const a = reg('Junin');
  const b = reg('Maria');
  followApproved(svc, a, b);
  const now = Date.now();
  const insert = svc.db.prepare('INSERT INTO positions (device_id, ts, lat, lng, acc, speed, heading, alt, battery, charging) VALUES (?,?,?,?,?,?,?,?,?,?)');
  svc.db.exec('BEGIN');
  // 6000 pontos a cada 8 s (~13 h): mais que o teto de 5000 da consulta
  for (let i = 6000; i >= 1; i--) insert.run(b.id, now - i * 8000, -20.5 + i * 1e-5, -47.4, 5, 5, 0, 0, 0.9, 0);
  svc.db.exec('COMMIT');

  const hist = svc.history(a, b.code, 24);
  assert.equal(hist.length, 5000);
  assert.equal(hist.at(-1).ts, now - 8000, 'o ponto mais recente precisa estar no rastro');
  assert.ok(hist[0].ts < hist.at(-1).ts, 'continua em ordem cronológica');
});

test('código do aparelho exige aprovação mesmo sem o ajuste de aprovação', () => {
  const { svc, reg } = setup();
  const a = reg('Ana');
  const b = reg('Bia');
  svc.ingest(b, { lat: -20.5, lng: -47.4 });
  const p = svc.follow(a, b.code);
  assert.equal(p.pending, true);
  assert.equal(p.pos, null);
  assert.equal(svc.me(b).requests.length, 1);
});

test('convite explícito continua entrando direto', () => {
  const { svc, reg } = setup();
  const a = reg('Ana');
  const b = reg('Bia');
  svc.ingest(b, { lat: -20.5, lng: -47.4 });
  const invite = svc.createInvite(b, 1);
  const p = svc.follow(a, invite.code);
  assert.equal(p.pending, false);
  assert.equal(p.pos.lat, -20.5);
});

test('repetir o código do aparelho não torna permanente um convite temporário', () => {
  const { svc, db, reg } = setup();
  const a = reg('Ana');
  const b = reg('Bia');
  const invite = svc.createInvite(b, 1);
  const first = svc.follow(a, invite.code);
  assert.equal(first.pending, false);
  const expiresAt = first.expiresAt;
  assert.ok(expiresAt > Date.now());

  const again = svc.follow(a, b.code);
  assert.equal(again.pending, false);
  assert.equal(again.expiresAt, expiresAt);

  db.prepare('UPDATE follows SET expires_at = ? WHERE follower_id = ? AND target_id = ?').run(Date.now() - 1000, a.id, b.id);
  assert.equal(svc.me(a).following.length, 0);
});

test('broadcastPerson preserva apelido, grupo e limite de cada seguidor', () => {
  const { svc, reg, published } = setup();
  const a = reg('Ana');
  const b = reg('Bia');
  const c = reg('Caio');
  followApproved(svc, a, b);
  followApproved(svc, c, b);
  svc.setFollowMeta(a, b.code, { alias: 'Bee', group: 'Família', speedLimit: 80 });
  published.length = 0;

  svc.updateProfile(b, { name: 'Bia Nova' });
  const toA = published.find(([id, m]) => id === a.id && m.t === 'person')?.[1].person;
  const toC = published.find(([id, m]) => id === c.id && m.t === 'person')?.[1].person;
  assert.equal(toA.name, 'Bee');
  assert.equal(toA.realName, 'Bia Nova');
  assert.equal(toA.group, 'Família');
  assert.equal(toA.speedLimit, 80);
  assert.equal(toC.name, 'Bia Nova');
});

test('desregistrar push só apaga o token do próprio aparelho', () => {
  const { svc, reg } = setup();
  const a = reg('Ana');
  const b = reg('Bia');
  const tokenA = 'a'.repeat(30);
  const tokenB = 'b'.repeat(30);
  svc.registerPush(a, { token: tokenA });
  svc.registerPush(b, { token: tokenB });
  svc.unregisterPush(a, tokenB);
  assert.equal(svc.q.tokensOf.all(b.id).length, 1);
  svc.unregisterPush(a, tokenA);
  assert.equal(svc.q.tokensOf.all(a.id).length, 0);
});
