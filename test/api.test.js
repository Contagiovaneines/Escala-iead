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
const push = require('../push');
const sent = [];
push.send = async (subscription, message) => { sent.push({ endpoint: subscription.endpoint, ...message }); return subscription.endpoint.endsWith('/morto'); };
const { handler, reminderMessages } = require('../server');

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
    assert.equal((await client()('POST', '/api/signup', { name: username === 'cantor1' ? 'Cantor Teste' : 'Cantor Segundo', phone: '11988887777', username, password: 'segredo1', skills: [louvor.functions[0].id], invite: many.token })).status, 201);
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
  assert.equal((await admin('POST', '/api/users', { name: 'Pessoa Promovida', username: 'promo', password: 'segredo1', role: 'admin' })).status, 403);
  assert.equal((await admin('PUT', '/api/users/u-ti', { name: 'Conta Tomada', password: 'segredo1' })).status, 403);
  assert.equal((await admin('POST', '/api/events', { name: 'Ensaio', date: day(1), departmentId: louvor.id })).status, 403);
  assert.equal((await admin('POST', '/api/organizations', { name: 'Nova', functions: [{ name: 'Som' }] })).status, 403);
  const singer = (await ti('GET', '/api/me')).data.users.find(person => person.username === 'cantor1');
  assert.equal((await admin('PUT', `/api/users/${singer.id}`, { name: 'Outro Nome', skills: [] })).status, 403);
  assert.equal((await member('POST', '/api/users', { name: 'Alguém' })).status, 403);
  assert.equal((await member('POST', '/api/invites', {})).status, 403);
});

test('líder ajusta funções de membros, mas não outros dados', async () => {
  const guest = (await leader('GET', '/api/me')).data.users.find(person => person.username === 'convidada');
  const changed = await leader('PUT', `/api/users/${guest.id}`, { name: 'Renomeada', skills: ['live', 'projector'] });
  assert.equal(changed.data.user.name, 'Pessoa Convidada');
  assert.deepEqual(changed.data.user.skills, ['live', 'projector']);
  assert.deepEqual((await leader('PUT', `/api/users/${guest.id}`, { skills: ['photo', 'live', 'projector'] })).data.user.skills, ['photo', 'live', 'projector']);
  await leader('PUT', `/api/users/${guest.id}`, { skills: ['live', 'projector'] });
  assert.equal((await leader('PUT', `/api/users/${guest.id}/active`, { active: false })).status, 403);
});

test('líder cria funções só na própria organização, sem mudar o nome dela', async () => {
  const before = (await leader('GET', '/api/me')).data.departments[0];
  const changed = await leader('PUT', '/api/organizations/multimedia', { name: 'Outro', functions: [...before.functions, { name: 'Som' }] });
  assert.equal(changed.status, 200);
  const after = (await leader('GET', '/api/me')).data.departments[0];
  assert.deepEqual([after.name, after.functions.map(item => item.name)], ['Multimídia', ['Fotos', 'Live', 'Projetor', 'Som']]);
  assert.equal((await leader('PUT', '/api/organizations/multimedia', { functions: before.functions })).status, 200);
  assert.equal((await leader('PUT', `/api/organizations/${louvor.id}`, { functions: [{ name: 'Som' }] })).status, 403);
  assert.equal((await leader('POST', '/api/organizations', { name: 'Nova', functions: [{ name: 'Som' }] })).status, 403);
  assert.equal((await member('PUT', '/api/organizations/multimedia', { functions: before.functions })).status, 403);
});

test('qualquer nível entra na escala e quem não tem função pode ocupar qualquer uma', async () => {
  const org = (await ti('POST', '/api/organizations', { name: 'Recepção', functions: [{ name: 'Porta' }, { name: 'Salão' }] })).data;
  const [door, hall] = org.functions.map(item => item.id);
  const add = async (name, role, skills) => (await ti('POST', '/api/users', { name, role, skills, departmentId: org.id, ...(role === 'member' ? {} : { username: name.split(' ')[0].toLowerCase(), password: 'segredo1' }) })).data.id;
  const boss = await add('Chefe Livre', 'admin', []);
  const guide = await add('Guia Porta', 'leader', [door]);
  const event = (await ti('POST', '/api/events', { name: 'Culto', date: day(5), departmentId: org.id })).data;
  const suggested = await ti('POST', `/api/scales/${MONTH}/${org.id}/suggest`);
  assert.equal(suggested.data.open, 0);
  const current = async () => (await ti('GET', '/api/me')).data.events.find(item => item.id === event.id).assignments;
  assert.deepEqual(await current(), { [door]: guide, [hall]: boss });
  assert.equal((await ti('PUT', `/api/events/${event.id}/assignment`, { role: hall, personId: guide })).status, 400);
  assert.equal((await ti('PUT', `/api/events/${event.id}/assignment`, { role: hall, personId: 'u-ti' })).status, 400);
  assert.equal((await ti('PUT', `/api/users/${boss}`, { name: 'Chefe Livre', role: 'admin', username: 'chefe', departmentId: org.id, skills: [door] })).data.released, 1);
});

test('troca de dia: a pessoa pede e a liderança só confirma dia sem conflito', async () => {
  const month = `${NEXT_YEAR}-08`;
  const org = async name => (await ti('POST', '/api/organizations', { name, functions: [{ name: 'Vaga' }] })).data;
  const [main, other] = [await org('Troca A'), await org('Troca B')];
  const role = main.functions[0].id;
  const person = async (name, username, rank = 'member') => (await ti('POST', '/api/users', { name, username, password: 'segredo1', role: rank, departmentId: main.id, skills: [role] })).data.id;
  const [ana, bia, caio] = [await person('Ana Troca', 'anat'), await person('Bia Troca', 'biat'), await person('Caio Troca', 'caiot')];
  await person('Lider Troca', 'lidert', 'leader');
  const [asker, chief, peer] = [client(), client(), client()];
  for (const [who, username] of [[asker, 'anat'], [chief, 'lidert'], [peer, 'biat']]) await who('POST', '/api/login', { username, password: 'segredo1' });
  const add = async (number, departmentId) => (await ti('POST', '/api/events', { name: 'Culto', date: `${month}-${number}`, departmentId })).data.id;
  const [first, second, third] = [await add('01', main.id), await add('08', main.id), await add('15', main.id)];
  for (const [event, personId] of [[first, ana], [second, bia], [third, caio]]) assert.equal((await ti('PUT', `/api/events/${event}/assignment`, { role, personId })).status, 200);
  await ti('POST', `/api/scales/${month}/${main.id}/publish`);
  // Bia também serve na outra organização no dia 1.
  await peer('POST', '/api/memberships', { departmentId: other.id, skills: [] });
  await ti('PUT', `/api/memberships/${other.id}/${bia}`, { approve: true });
  const clash = await add('01', other.id);
  assert.equal((await ti('PUT', `/api/events/${clash}/assignment`, { role: other.functions[0].id, personId: bia })).status, 200);

  assert.equal((await peer('POST', '/api/swaps', { eventId: first, role })).status, 404);
  assert.deepEqual((await asker('GET', `/api/swaps/options?event=${first}&role=${role}`)).data.map(item => item.eventId), [third]);
  assert.equal((await asker('POST', '/api/swaps', { eventId: first, role, targetEventId: second })).status, 409);
  assert.equal((await asker('POST', '/api/swaps', { eventId: first, role })).status, 201);
  assert.equal((await asker('POST', '/api/swaps', { eventId: first, role })).status, 409);
  assert.equal((await peer('GET', '/api/me')).data.swaps.length, 0);
  const [swap] = (await chief('GET', '/api/me')).data.swaps;
  assert.equal((await asker('PUT', `/api/swaps/${swap.id}`, { targetEventId: third })).status, 404);
  const blocked = await chief('PUT', `/api/swaps/${swap.id}`, { targetEventId: second });
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /Bia Troca já está na escala de Troca B em 01\/08\. Escolha outro dia/);
  assert.equal((await chief('PUT', `/api/swaps/${swap.id}`, { targetEventId: third })).status, 200);
  const after = (await asker('GET', '/api/me')).data;
  assert.deepEqual([first, second, third].map(id => after.events.find(event => event.id === id).assignments[role]), [caio, bia, ana]);
  assert.equal(after.swaps.length, 0);
  assert.equal(after.scales.find(scale => scale.month === month).status, 'published');
});

test('cada organização só tem as próprias funções e pode ter equipe separada', async () => {
  const org = (await ti('POST', '/api/organizations', { name: 'Apoio', functions: [{ name: 'Porta', exclusive: true }, { name: 'Som' }] })).data;
  assert.deepEqual(org.functions.map(item => item.name), ['Porta', 'Som']);
  assert.equal((await ti('POST', '/api/users', { name: 'Apoio Um', departmentId: org.id, skills: ['live'] })).status, 400);
  assert.equal((await ti('POST', '/api/users', { name: 'Apoio Um', departmentId: org.id, skills: org.functions.map(item => item.id) })).status, 400);
});

test('escala completa: montar, publicar, ver como membro e remover pessoa', async () => {
  for (const [name, skill] of [['Foto Um', 'photo'], ['Live Um', 'live'], ['Projetor Um', 'projector']]) {
    assert.equal((await admin('POST', '/api/users', { name, skills: [skill] })).status, 201);
  }
  const event = (await leader('POST', '/api/events', { name: 'Culto', date: day(3), time: '18:30' })).data;
  assert.equal((await leader('POST', `/api/scales/${MONTH}/multimedia/publish`)).status, 409);
  assert.equal((await leader('POST', `/api/scales/${MONTH}/multimedia/suggest`)).data.open, 0);
  assert.deepEqual((await member('GET', '/api/me')).data.events.map(item => item.assignments), [{}]);
  assert.equal((await admin('POST', '/api/events', { name: 'culto', date: day(3), time: '18:30' })).status, 409);
  assert.equal((await leader('POST', `/api/scales/${MONTH}/multimedia/publish`)).status, 200);
  const seen = (await member('GET', '/api/me')).data;
  assert.equal(seen.events.length, 1);
  assert.ok(seen.users.every(person => person.phone === undefined && person.username === undefined));

  const photographer = seen.events[0].assignments.photo;
  assert.equal((await admin('PUT', `/api/users/${photographer}/active`, { active: false })).data.released, 1);
  const after = (await admin('GET', '/api/me')).data.events.find(item => item.id === event.id);
  assert.equal(after.assignments.photo, '');
  // Sem fotógrafo, a vaga vai para quem não tem função definida.
  assert.equal((await leader('POST', `/api/scales/${MONTH}/multimedia/suggest`)).data.open, 0);
  const refilled = (await admin('GET', '/api/me')).data;
  assert.deepEqual(refilled.users.find(person => person.id === refilled.events.find(item => item.id === event.id).assignments.photo).skills, []);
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

test('entrar em outra organização depende de confirmação e a pessoa só vê a escala depois', async () => {
  const guest = client();
  await guest('POST', '/api/login', { username: 'cantor1', password: 'segredo1' });
  assert.equal((await guest('POST', '/api/memberships', { departmentId: 'multimedia', skills: ['photo'] })).data.status, 'pending');
  assert.equal((await guest('POST', '/api/memberships', { departmentId: 'multimedia', skills: ['photo'] })).status, 409);
  let me = (await guest('GET', '/api/me')).data;
  assert.deepEqual(me.departments.map(item => item.id), [louvor.id]);
  assert.ok(!me.users.some(person => person.departmentId === 'multimedia'));
  assert.equal((await guest('PUT', `/api/memberships/multimedia/${me.user.id}`, { approve: true })).status, 403);

  const [request] = (await leader('GET', '/api/me')).data.requests;
  assert.equal(request.name, 'Cantor Teste');
  assert.equal((await leader('PUT', `/api/memberships/multimedia/${request.id}`, { approve: true })).status, 200);
  me = (await guest('GET', '/api/me')).data;
  assert.equal(me.departments.length, 2);
  assert.equal(me.isManager, false);

  // Administrador da segunda organização cuida só do vínculo dela.
  const row = (await admin('GET', '/api/me')).data.users.find(person => person.id === request.id);
  assert.equal(row.editLevel, 'membership');
  await admin('PUT', `/api/users/${request.id}`, { membershipId: 'multimedia', skills: ['photo'], name: 'Nome Trocado', password: 'invadida1' });
  assert.equal((await client()('POST', '/api/login', { username: 'cantor1', password: 'invadida1' })).status, 401);
});

test('a mesma pessoa não é escalada em duas organizações na mesma data', async () => {
  const person = (await ti('GET', '/api/me')).data.users.find(entry => entry.username === 'cantor1');
  const [one, two] = [(await ti('POST', '/api/events', { name: 'Ensaio', date: day(20), departmentId: louvor.id })).data, (await ti('POST', '/api/events', { name: 'Culto', date: day(20), departmentId: 'multimedia' })).data];
  assert.equal((await ti('PUT', `/api/events/${one.id}/assignment`, { role: louvor.functions[0].id, personId: person.id })).status, 200);
  const blocked = await ti('PUT', `/api/events/${two.id}/assignment`, { role: 'photo', personId: person.id });
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /Louvor/);
  await ti('POST', `/api/scales/${MONTH}/multimedia/suggest`);
  assert.notEqual((await ti('GET', '/api/me')).data.events.find(event => event.id === two.id).assignments.photo, person.id);
});

test('foto aparece para a própria pessoa e a gestão, não para colegas nem outra organização', async () => {
  const [owner, peer] = [client(), client()];
  await owner('POST', '/api/login', { username: 'cantor2', password: 'segredo1' });
  await peer('POST', '/api/login', { username: 'cantor1', password: 'segredo1' });
  assert.equal((await owner('PUT', '/api/account/photo', { image: 'data:image/svg+xml;base64,PHN2Zz4=' })).status, 400);
  assert.equal((await owner('PUT', '/api/account/photo', { image: `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString('base64')}` })).status, 200);
  const me = (await owner('GET', '/api/me')).data.user;
  assert.ok(me.photo);
  const login = await fetch(`${base}/api/login`, { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'senha-ti' }) });
  const photo = await fetch(`${base}/api/users/${me.id}/photo`, { headers: { cookie: login.headers.get('set-cookie').split(';')[0] } });
  assert.equal(photo.headers.get('content-type'), 'image/jpeg');
  assert.equal((await photo.arrayBuffer()).byteLength, 6);
  assert.equal((await peer('GET', `/api/users/${me.id}/photo`)).status, 404);
  assert.equal((await admin('GET', `/api/users/${me.id}/photo`)).status, 404);
  assert.equal((await peer('GET', '/api/me')).data.users.find(person => person.id === me.id).photo, undefined);
});

test('nome precisa ter sobrenome; sair de uma organização mantém a outra', async () => {
  assert.equal((await ti('POST', '/api/users', { name: 'Fulano' })).status, 400);
  const person = (await ti('GET', '/api/me')).data.users.find(entry => entry.username === 'cantor1');
  assert.equal((await ti('PUT', `/api/users/${person.id}/active`, { active: false, membershipId: louvor.id })).status, 200);
  const rows = (await ti('GET', '/api/me')).data.users.filter(entry => entry.id === person.id);
  assert.deepEqual(rows.map(row => [row.departmentId, row.active]), [['multimedia', true]]);
});

test('líder convida membros para a própria organização, sem criar gestores', async () => {
  assert.equal((await leader('POST', '/api/invites', { departmentId: 'multimedia', role: 'member', multiple: true })).status, 201);
  assert.equal((await leader('POST', '/api/invites', { departmentId: 'multimedia', role: 'leader' })).status, 403);
  assert.equal((await leader('POST', '/api/invites', { departmentId: louvor.id, role: 'member' })).status, 403);
  assert.ok((await leader('GET', '/api/me')).data.invites.every(invite => invite.role === 'member'));
});

test('nome completo não repete e a ficha é opcional, validada e só da liderança', async () => {
  const add = body => ti('POST', '/api/users', { skills: ['live'], ...body });
  const profile = { churchRole: 'Cooperador', birthDate: '1990-02-28', maritalStatus: 'Casado(a)', cpf: '529.982.247-25', rg: '12.345.678-9' };
  const { id } = (await add({ name: 'José da Silva', profile })).data;
  assert.equal((await add({ name: 'jose  da SILVA' })).status, 409);
  for (const bad of [{ cpf: '111.111.111-11' }, { cpf: '529.982.247-24' }, { birthDate: '2999-01-01' }, { baptismDate: '2020-02-31' }, { maritalStatus: 'x' }]) assert.equal((await add({ name: 'Ficha Inválida', profile: bad })).status, 400);
  assert.deepEqual((await leader('GET', `/api/users/${id}/profile?documents=1`)).data, { ...profile, cpf: '52998224725' });
  const masked = (await leader('GET', `/api/users/${id}/profile`)).data;
  assert.deepEqual([masked.cpf, masked.rg], ['••••••25', '••••••-9']);
  const stored = fs.readFileSync(STORE, 'utf8');
  for (const secret of ['52998224725', '12.345.678-9', 'Cooperador', '11988887777']) assert.ok(!stored.includes(secret), secret);
  const guest = client();
  await guest('POST', '/api/login', { username: 'cantor2', password: 'segredo1' });
  assert.equal((await guest('GET', `/api/users/${id}/profile`)).status, 404);
  assert.equal((await client()('GET', `/api/users/${id}/profile`)).status, 401);
  assert.ok(!JSON.stringify((await ti('GET', '/api/me')).data).includes('52998224725'));
  assert.equal((await ti('PUT', `/api/users/${id}`, { name: 'José da Silva', skills: ['live'], profile: { rg: '' } })).status, 200);
  assert.deepEqual((await ti('GET', `/api/users/${id}/profile?documents=1`)).data, { churchRole: 'Cooperador', birthDate: '1990-02-28', maritalStatus: 'Casado(a)', cpf: '52998224725' });
  assert.equal((await ti('PUT', `/api/users/${id}`, { name: 'Cantor Teste', skills: ['live'] })).status, 409);
});

test('senha fácil é recusada e as respostas levam cabeçalhos de proteção', async () => {
  for (const password of ['curta12', '12345678', 'pessoa.fraca']) assert.equal((await ti('POST', '/api/users', { name: 'Pessoa Fraca', username: 'pessoa.fraca', password, skills: ['live'] })).status, 400);
  assert.deepEqual(require('../vercel.json').routes[0].headers, require('../headers'));
  const page = await fetch(`${base}/`);
  assert.match(page.headers.get('content-security-policy'), /script-src 'self';/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  for (const file of ['server.js', 'vault.js', 'data/store.json', 'package.json', '.env']) assert.equal((await fetch(`${base}/${file}`)).status, 404);
});

test('notificações: só serviços oficiais, avisa quem foi escalado e esquece aparelho inativo', async () => {
  const keys = { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) };
  const guest = client();
  await guest('POST', '/api/login', { username: 'cantor1', password: 'segredo1' });
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://169.254.169.254/x', 'https://fcm.googleapis.com.exemplo.com/x']) assert.equal((await guest('PUT', '/api/push', { endpoint, keys })).status, 400);
  assert.equal((await guest('PUT', '/api/push', { endpoint: 'https://fcm.googleapis.com/vivo', keys })).status, 200);
  assert.equal((await guest('PUT', '/api/push', { endpoint: 'https://web.push.apple.com/morto', keys })).status, 200);
  const month = `${NEXT_YEAR}-05`;
  const id = (await guest('GET', '/api/me')).data.user.id;
  // Primeira segunda-feira do mês e o domingo seguinte.
  const monday = [1, 2, 3, 4, 5, 6, 7].map(number => `${month}-0${number}`).find(date => new Date(`${date}T12:00:00Z`).getUTCDay() === 1);
  const sunday = `${month}-${String(Number(monday.slice(8)) + 6).padStart(2, '0')}`;
  await ti('PUT', `/api/users/${id}`, { membershipId: 'multimedia', name: 'Cantor Teste', username: 'cantor1', skills: ['photo'] });
  const event = (await ti('POST', '/api/events', { name: 'Culto', date: sunday, departmentId: 'multimedia' })).data;
  await ti('POST', '/api/users', { name: 'Vaga Live', skills: ['live'] });
  await ti('POST', '/api/users', { name: 'Vaga Projetor', skills: ['projector'] });
  await ti('POST', `/api/scales/${month}/multimedia/suggest`);
  await ti('PUT', `/api/events/${event.id}/assignment`, { role: 'photo', personId: id });
  sent.length = 0;
  assert.equal((await ti('POST', `/api/scales/${month}/multimedia/publish`)).status, 200);
  assert.ok(sent.some(message => message.endpoint.endsWith('/vivo') && /Fotos/.test(message.body)));
  assert.deepEqual(JSON.parse(fs.readFileSync(STORE, 'utf8')).users.find(user => user.id === id).push.map(item => item.endpoint), ['https://fcm.googleapis.com/vivo']);
  // Lembretes: 4 dias antes às 9h, véspera às 18h e 3 horas antes, sem repetir nem passar da hora.
  const store = JSON.parse(fs.readFileSync(STORE, 'utf8'));
  store.scales[`multimedia|${month}`].publishedAt = '2020-01-01T00:00:00.000Z';
  fs.writeFileSync(STORE, JSON.stringify(store));
  await ti('GET', '/api/me');
  const before = days => new Date(Date.parse(`${sunday}T12:00:00Z`) - days * 86400000).toISOString().slice(0, 10);
  const titles = now => reminderMessages(now).filter(message => message.person.id === id).map(message => message.title.split(/[:,]/)[0]);
  const early = reminderMessages(`${before(4)}T09:05`).find(message => message.person.id === id);
  assert.match(early.body, new RegExp(`Fotos .*\\nPrecisa trocar\\? Peça até ${before(3).slice(8)}/${before(3).slice(5, 7)}\\.`));
  assert.deepEqual([`${before(4)}T08:59`, `${before(3)}T09:05`, `${before(1)}T17:59`, `${before(1)}T18:00`, `${sunday}T15:29`, `${sunday}T15:30`, `${sunday}T18:30`].map(titles),
    [[], [], [], ['Amanhã'], [], ['Hoje você está na escala'], []]);
  assert.equal((await guest('PUT', '/api/reminders', { earlyDays: 2, earlyHour: 9, eveHour: 18, hoursBefore: 3 })).status, 400);
  assert.equal((await guest('PUT', '/api/reminders', { earlyDays: 0, earlyHour: 9, eveHour: 20, hoursBefore: 1 })).status, 200);
  assert.deepEqual([`${before(4)}T09:05`, `${before(1)}T19:00`, `${before(1)}T20:00`, `${sunday}T15:30`, `${sunday}T17:30`].map(titles), [[], [], ['Amanhã'], [], ['Hoje você está na escala']]);
  const raw = (await ti('GET', '/api/me')).data;
  assert.ok(!JSON.stringify(raw).includes('privateKey') && !JSON.stringify(raw).includes('/vivo'));
});

test('lembrete sai uma vez só e a troca respeita o prazo de 3 dias', async () => {
  const at = days => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(Date.now() + days * 86400000));
  const org = (await ti('POST', '/api/organizations', { name: 'Prazo', functions: [{ name: 'Vaga' }] })).data;
  const role = org.functions[0].id;
  const id = (await ti('POST', '/api/users', { name: 'Pessoa Prazo', username: 'prazo', password: 'segredo1', departmentId: org.id, skills: [] })).data.id;
  const who = client();
  await who('POST', '/api/login', { username: 'prazo', password: 'segredo1' });
  await who('PUT', '/api/push', { endpoint: 'https://fcm.googleapis.com/prazo', keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });
  const events = [];
  for (const days of [0, 2, 3]) events.push((await ti('POST', '/api/events', { name: 'Culto', date: at(days), time: '23:59', departmentId: org.id })).data.id);
  for (const event of events) await ti('PUT', `/api/events/${event}/assignment`, { role, personId: id });
  for (const month of new Set([0, 2, 3].map(days => at(days).slice(0, 7)))) assert.equal((await ti('POST', `/api/scales/${month}/${org.id}/publish`)).status, 200);
  assert.equal((await who('POST', '/api/swaps', { eventId: events[1], role })).status, 400);
  assert.equal((await who('POST', '/api/swaps', { eventId: events[2], role })).status, 201);
  // Simula o horário do lembrete sem depender da hora em que o teste roda.
  const store = JSON.parse(fs.readFileSync(STORE, 'utf8'));
  for (const scale of Object.values(store.scales)) if (scale.departmentId === org.id) scale.publishedAt = '2020-01-01T00:00:00.000Z';
  store.events.find(event => event.id === events[0]).date = at(1);
  store.users.find(user => user.id === id).reminders = { eveHour: 0.01, earlyDays: 0, hoursBefore: 0 };
  fs.writeFileSync(STORE, JSON.stringify(store));
  sent.length = 0;
  await Promise.all([ti('GET', '/api/cron/reminders'), ti('GET', '/api/cron/reminders'), who('GET', '/api/me')]);
  assert.equal(sent.filter(message => message.endpoint.endsWith('/prazo') && /^Amanhã/.test(message.title)).length, 1);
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
    departments: [{ id: 'multimedia', name: 'Multimídia', functions: [{ id: 'photo', name: 'Fotos', color: '#ba82df', exclusive: true }, { id: 'live', name: 'Live' }, { id: 'projector', name: 'Projetor' }] }, { id: 'louvor', name: 'Louvor (exemplo)' }],
    users: [tiAccount, { id: 'u-ana', username: 'ana', name: 'Ana Lima', departmentId: 'multimedia', skills: ['photo'], role: 'member' }, { id: 'u-louvor', username: 'louvor', name: 'Lucas', departmentId: 'louvor', skills: ['live'], role: 'member' }, { id: 'u-real', username: 'real', name: 'Pessoa Real', departmentId: 'multimedia', skills: ['live'], role: 'member' }],
    events: [{ id: 'e-ceia', name: 'Ceia', date: '2026-12-05', time: '18:30', departmentId: 'multimedia', assignments: {} }, { id: 'e-real', name: 'Culto', date: day(3), time: '18:30', departmentId: 'multimedia', assignments: { photo: 'u-ana', live: 'u-real' } }],
    availability: [], scales: { [`multimedia|${MONTH}`]: { departmentId: 'multimedia', month: MONTH, status: 'published' }, 'multimedia|2026-12': { departmentId: 'multimedia', month: '2026-12', status: 'published' } },
  }));
  const { data } = await ti('GET', '/api/me');
  assert.deepEqual(data.users.map(user => user.id).sort(), ['u-real', 'u-ti']);
  assert.deepEqual(data.departments.map(item => item.id), ['multimedia']);
  assert.equal(data.departments[0].functions.length, 3);
  assert.equal(data.departments[0].functions[0].exclusive, false);
  assert.deepEqual(data.events.map(event => event.assignments), [{ photo: '', live: 'u-real' }]);
  assert.deepEqual(data.scales.map(scale => scale.status), ['draft']);
  assert.equal(JSON.parse(fs.readFileSync(STORE, 'utf8')).demoVersion, 4);
  assert.ok(fs.readdirSync(DATA_DIR).some(name => name.startsWith('store.backup')));
});
