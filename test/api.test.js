const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'escala-test-'));
process.env.DATA_DIR = DATA_DIR;
process.env.INITIAL_ADMIN_PASSWORD = 'senha-ti';
const STORE = path.join(DATA_DIR, 'store.json');
const { handler } = require('../server');

const server = http.createServer(handler);
let base;
const ti = client();
const admin = client();
const leader = client();
const member = client();
const NEXT_YEAR = new Date().getFullYear() + 1;
const MONTH = `${NEXT_YEAR}-03`;
const day = number => `${MONTH}-${String(number).padStart(2, '0')}`;

function client() {
  let cookie = '';
  return async (method, route, body) => {
    const response = await fetch(base + route, { method, headers: { cookie, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const set = response.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: response.status, data: await response.json() };
  };
}

test.before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });

test('instalação nova começa sem dados fictícios', async () => {
  assert.equal((await ti('POST', '/api/login', { username: 'admin', password: 'admin' })).status, 401);
  assert.equal((await ti('POST', '/api/login', { username: 'admin', password: 'senha-ti' })).status, 200);
  const { data } = await ti('GET', '/api/me');
  assert.equal(data.users.length, 1);
  assert.equal(data.events.length, 0);
});

let louvor;
test('TI cria organização com funções próprias e contas de qualquer nível', async () => {
  const created = await ti('POST', '/api/organizations', { name: 'Louvor', functions: [{ name: 'Vocal' }, { name: 'Teclado' }] });
  assert.equal(created.status, 201);
  louvor = created.data;
  for (const [username, role] of [['adm', 'admin'], ['lider', 'leader'], ['outroti', 'ti']]) {
    assert.equal((await ti('POST', '/api/users', { name: `Conta ${username}`, username, password: 'segredo1', departmentId: 'multimedia', role })).status, 201);
  }
  await admin('POST', '/api/login', { username: 'adm', password: 'segredo1' });
  await leader('POST', '/api/login', { username: 'lider', password: 'segredo1' });
});

test('cadastro só funciona com convite, que vale uma vez e leva à organização certa', async () => {
  const form = { name: 'Pessoa Convidada', phone: '11988887777', username: 'convidada', password: 'segredo1', skills: ['live'] };
  assert.equal((await member('POST', '/api/signup', form)).status, 403);
  const invite = (await admin('POST', '/api/invites', { departmentId: 'multimedia', role: 'member' })).data;
  assert.equal((await member('GET', `/api/invites/${invite.token}`)).data.department.name, 'Multimídia');
  assert.equal((await member('POST', '/api/signup', { ...form, invite: invite.token, role: 'ti', departmentId: louvor.id })).status, 201);
  const me = (await member('GET', '/api/me')).data;
  assert.equal(me.user.role, 'member');
  assert.equal(me.user.departmentId, 'multimedia');
  assert.equal((await client()('POST', '/api/signup', { ...form, username: 'segunda', invite: invite.token })).status, 403);
});

test('convite para várias pessoas só cria membros', async () => {
  const many = (await ti('POST', '/api/invites', { departmentId: louvor.id, role: 'member', multiple: true })).data;
  for (const username of ['cantor1', 'cantor2']) {
    assert.equal((await client()('POST', '/api/signup', { name: 'Cantor Teste', phone: '11988887777', username, password: 'segredo1', skills: [louvor.functions[0].id], invite: many.token })).status, 201);
  }
  assert.equal((await ti('POST', '/api/invites', { departmentId: louvor.id, role: 'admin', multiple: true })).data.maxUses, 1);
  assert.equal((await ti('POST', '/api/invites', { departmentId: louvor.id, role: 'ti' })).status, 403);
});

test('administrador não alcança outra organização nem se promove', async () => {
  const me = (await admin('GET', '/api/me')).data;
  assert.deepEqual(me.departments.map(item => item.id), ['multimedia']);
  assert.ok(!me.users.some(person => person.departmentId === louvor.id));
  assert.ok(me.invites.every(invite => invite.role !== 'admin'));
  assert.equal((await admin('POST', '/api/users', { name: 'Invasor', departmentId: louvor.id })).status, 403);
  assert.equal((await admin('POST', '/api/users', { name: 'Promovido', username: 'promo', password: 'segredo1', role: 'admin' })).status, 403);
  assert.equal((await admin('PUT', '/api/users/u-ti', { name: 'Tomada', password: 'segredo1' })).status, 403);
  assert.equal((await admin('POST', '/api/events', { name: 'Ensaio', date: day(1), departmentId: louvor.id })).status, 403);
  assert.equal((await admin('POST', '/api/organizations', { name: 'Nova', functions: [{ name: 'Som' }] })).status, 403);
  const singer = (await ti('GET', '/api/me')).data.users.find(person => person.username === 'cantor1');
  assert.equal((await admin('PUT', `/api/users/${singer.id}`, { name: 'Outro', skills: [] })).status, 403);
  assert.equal((await member('POST', '/api/users', { name: 'Alguém' })).status, 403);
  assert.equal((await member('POST', '/api/invites', {})).status, 403);
});

test('líder ajusta funções de membros, mas não outros dados', async () => {
  const guest = (await leader('GET', '/api/me')).data.users.find(person => person.username === 'convidada');
  const changed = await leader('PUT', `/api/users/${guest.id}`, { name: 'Renomeada', skills: ['live', 'projector'] });
  assert.equal(changed.data.user.name, 'Pessoa Convidada');
  assert.deepEqual(changed.data.user.skills, ['live', 'projector']);
  assert.equal((await leader('PUT', `/api/users/${guest.id}`, { skills: ['photo', 'live'] })).status, 400);
  assert.equal((await leader('PUT', `/api/users/${guest.id}/active`, { active: false })).status, 403);
});

test('escala completa: montar, publicar, ver como membro e remover pessoa', async () => {
  for (const [name, skill] of [['Foto Um', 'photo'], ['Live Um', 'live'], ['Projetor Um', 'projector']]) {
    assert.equal((await admin('POST', '/api/users', { name, skills: [skill] })).status, 201);
  }
  const event = (await leader('POST', '/api/events', { name: 'Culto', date: day(3), time: '18:30' })).data;
  assert.equal((await leader('POST', `/api/scales/${MONTH}/multimedia/publish`)).status, 409);
  assert.equal((await leader('POST', `/api/scales/${MONTH}/multimedia/suggest`)).data.open, 0);
  assert.equal((await member('GET', '/api/me')).data.events.length, 0);
  assert.equal((await leader('POST', `/api/scales/${MONTH}/multimedia/publish`)).status, 200);
  const seen = (await member('GET', '/api/me')).data;
  assert.equal(seen.events.length, 1);
  assert.ok(seen.users.every(person => person.phone === undefined && person.username === undefined));

  const photographer = seen.events[0].assignments.photo;
  assert.equal((await admin('PUT', `/api/users/${photographer}/active`, { active: false })).data.released, 1);
  const after = (await admin('GET', '/api/me')).data.events.find(item => item.id === event.id);
  assert.equal(after.assignments.photo, '');
  assert.equal((await leader('POST', `/api/scales/${MONTH}/multimedia/suggest`)).data.open, 1);
});

test('aviso continua valendo depois de visto e volta atrás só ao ser cancelado', async () => {
  const me = (await member('GET', '/api/me')).data.user;
  await admin('POST', '/api/events', { name: 'Vigília', date: day(10) });
  const notice = (await member('POST', '/api/availability', { date: day(10) })).data;
  await leader('PATCH', `/api/availability/${notice.id}`);
  const find = async () => (await leader('GET', '/api/me')).data.events.find(item => item.name === 'Vigília');
  const target = await find();
  assert.equal((await leader('PUT', `/api/events/${target.id}/assignment`, { role: 'live', personId: me.id })).status, 409);
  assert.equal((await member('DELETE', `/api/availability/${notice.id}`)).status, 200);
  assert.equal((await leader('PUT', `/api/events/${target.id}/assignment`, { role: 'live', personId: me.id })).status, 200);
});

test('trocar a senha derruba sessões antigas; remover a pessoa derruba o acesso', async () => {
  const other = client();
  await other('POST', '/api/login', { username: 'convidada', password: 'segredo1' });
  assert.equal((await member('PUT', '/api/account', { name: 'Pessoa Convidada', phone: '', currentPassword: 'errada', newPassword: 'novasenha' })).status, 403);
  assert.equal((await member('PUT', '/api/account', { name: 'Pessoa Convidada', phone: '', currentPassword: 'segredo1', newPassword: 'novasenha' })).status, 200);
  assert.equal((await member('GET', '/api/me')).status, 200);
  assert.equal((await other('GET', '/api/me')).status, 401);
  const id = (await member('GET', '/api/me')).data.user.id;
  await admin('PUT', `/api/users/${id}/active`, { active: false });
  assert.equal((await member('GET', '/api/me')).status, 401);
  assert.equal((await member('POST', '/api/login', { username: 'convidada', password: 'novasenha' })).status, 401);
});

test('mudar o próprio login exige a senha atual e um login livre', async () => {
  const account = body => admin('PUT', '/api/account', { name: 'Conta adm', phone: '', ...body });
  assert.equal((await account({ username: 'novoadm' })).status, 403);
  assert.equal((await account({ username: 'lider', currentPassword: 'segredo1' })).status, 409);
  assert.equal((await account({ username: 'novoadm', currentPassword: 'segredo1' })).status, 200);
  assert.equal((await client()('POST', '/api/login', { username: 'adm', password: 'segredo1' })).status, 401);
  assert.equal((await client()('POST', '/api/login', { username: 'novoadm', password: 'segredo1' })).status, 200);
});

test('gravações simultâneas não se perdem', async () => {
  const before = (await admin('GET', '/api/me')).data.users.length;
  await Promise.all(Array.from({ length: 15 }, (_, index) => admin('POST', '/api/users', { name: `Simultâneo ${index}` })));
  assert.equal((await admin('GET', '/api/me')).data.users.length, before + 15);
});

test('login bloqueia após muitas tentativas erradas', async () => {
  const attacker = client();
  for (let index = 0; index < 8; index++) await attacker('POST', '/api/login', { username: 'lider', password: 'errada' });
  assert.equal((await attacker('POST', '/api/login', { username: 'lider', password: 'segredo1' })).status, 429);
});

test('migração tira os dados de demonstração, preserva os reais e guarda cópia', async () => {
  const current = JSON.parse(fs.readFileSync(STORE, 'utf8'));
  const tiAccount = current.users.find(user => user.id === 'u-ti');
  fs.writeFileSync(STORE, JSON.stringify({
    demoVersion: 4,
    departments: [{ id: 'multimedia', name: 'Multimídia' }, { id: 'louvor', name: 'Louvor (exemplo)' }],
    users: [tiAccount, { id: 'u-ana', username: 'ana', name: 'Ana Lima', departmentId: 'multimedia', skills: ['photo'], role: 'member' }, { id: 'u-louvor', username: 'louvor', name: 'Lucas', departmentId: 'louvor', skills: ['live'], role: 'member' }, { id: 'u-real', username: 'real', name: 'Pessoa Real', departmentId: 'multimedia', skills: ['live'], role: 'member' }],
    events: [{ id: 'e-ceia', name: 'Ceia', date: '2026-12-05', time: '18:30', departmentId: 'multimedia', assignments: {} }, { id: 'e-real', name: 'Culto', date: day(3), time: '18:30', departmentId: 'multimedia', assignments: { photo: 'u-ana', live: 'u-real' } }],
    availability: [], scales: { [`multimedia|${MONTH}`]: { departmentId: 'multimedia', month: MONTH, status: 'published' }, 'multimedia|2026-12': { departmentId: 'multimedia', month: '2026-12', status: 'published' } },
  }));
  const { data } = await ti('GET', '/api/me');
  assert.deepEqual(data.users.map(user => user.id).sort(), ['u-real', 'u-ti']);
  assert.deepEqual(data.departments.map(item => item.id), ['multimedia']);
  assert.equal(data.departments[0].functions.length, 3);
  assert.deepEqual(data.events.map(event => event.assignments), [{ photo: '', live: 'u-real' }]);
  assert.deepEqual(data.scales.map(scale => scale.status), ['draft']);
  assert.equal(JSON.parse(fs.readFileSync(STORE, 'utf8')).demoVersion, 4);
  assert.ok(fs.readdirSync(DATA_DIR).some(name => name.startsWith('store.backup')));
});
