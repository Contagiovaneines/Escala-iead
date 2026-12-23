const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { canServe, suggestAssignments, nextCandidate } = require('./scheduler');
const push = require('./push');
const vault = require('./vault');
const SECURITY_HEADERS = require('./headers');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4173);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'store.json');
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const SCHEMA_VERSION = 6;
// A versão anterior do app refaz as escalas se não achar este número; mantê-lo permite voltar atrás ou usar as duas no mesmo banco.
const LEGACY_DEMO_VERSION = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FUNCTIONS = [
  { id: 'photo', name: 'Fotos', color: '#ba82df', exclusive: false },
  { id: 'live', name: 'Live', color: '#4da889', exclusive: false },
  { id: 'projector', name: 'Projetor', color: '#e0a644', exclusive: false },
];
const FUNCTION_COLORS = ['#ba82df', '#4da889', '#e0a644', '#4f7be8', '#d9707f', '#3aa6b9', '#8a9a3b', '#c2703d', '#7a6bd6', '#5f7186'];
const ACCESS_RANK = { member: 0, leader: 1, admin: 2, ti: 3 };
const MAX_DEVICES = 6;
// Pedidos de troca só até 3 dias antes da escala.
const SWAP_MIN_DAYS = 3;
// Zero desliga o lembrete.
const REMINDER_DEFAULTS = { earlyDays: 4, earlyHour: 9, eveHour: 18, hoursBefore: 3 };
const REMINDER_HOURS = Array.from({ length: 16 }, (_, index) => index + 7);
const REMINDER_CHOICES = { earlyDays: [0, 3, 4, 5, 6, 7], earlyHour: REMINDER_HOURS, eveHour: [0, ...REMINDER_HOURS], hoursBefore: [0, 1, 2, 3, 4, 5, 6] };
const MAX_PHOTO_BYTES = 200 * 1024;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const STATIC_FILES = new Set(['index.html', 'styles.css', 'app.js', 'theme.js', 'sw.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png', 'icons/badge.png', 'icons/favicon.svg', 'icons/favicon.ico']);
const SESSION_SECRET = process.env.SESSION_SECRET || (process.env.VERCEL ? '' : 'local-demo-secret-change-before-deploy');
let db = null;
let dbVersion = 0;
let neonClientPromise = null;
let neonSchemaReady = false;
let requestQueue = Promise.resolve();
const loginFailures = new Map();

function passwordRecord(password, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}

function seedDatabase() {
  let password = process.env.INITIAL_ADMIN_PASSWORD;
  if (!password && process.env.VERCEL) throw Object.assign(new Error('Configure INITIAL_ADMIN_PASSWORD antes de inicializar o banco no Vercel.'), { status: 503 });
  if (!password) {
    password = crypto.randomBytes(6).toString('base64url');
    console.log(`\nPrimeiro acesso criado. Login: admin  Senha: ${password}\nEntre e troque a senha em "Minha conta".\n`);
  }
  const secret = passwordRecord(password);
  return {
    schemaVersion: SCHEMA_VERSION,
    demoVersion: LEGACY_DEMO_VERSION,
    departments: [{ id: 'multimedia', name: 'Multimídia', functions: structuredClone(DEFAULT_FUNCTIONS) }],
    users: [{ id: 'u-ti', username: 'admin', name: 'Administrador TI', phone: '', departmentId: 'multimedia', skills: [], role: 'ti', active: true, passwordSalt: secret.salt, passwordHash: secret.hash, createdAt: new Date().toISOString() }],
    events: [], availability: [], scales: {}, invites: [],
  };
}

// Contas, eventos e departamento fictícios das versões de demonstração.
const DEMO_USER_IDS = new Set(['u-leader', 'u-ana', 'u-bia', 'u-bruno', 'u-camila', 'u-davi', 'u-demo', 'u-louvor', 'u-carol', 'u-fernanda', 'u-eduardo', 'u-felipe', 'u-gabriel', 'u-igor']);
const DEMO_EVENT_IDS = new Set(['e-ceia', 'e-culto-06', 'e-culto-13', 'e-natal', 'e-culto-27', 'e-ano-novo']);

function needsMigration(database) { return (database.schemaVersion || 0) < SCHEMA_VERSION; }

function migrateDatabase(database) {
  database.departments ||= [{ id: 'multimedia', name: 'Multimídia' }];
  database.users ||= [];
  database.events ||= [];
  database.availability ||= [];
  database.scales ||= {};
  database.invites ||= [];

  database.users = database.users.filter(user => !DEMO_USER_IDS.has(user.id));
  database.events = database.events.filter(event => !DEMO_EVENT_IDS.has(event.id));
  database.availability = database.availability.filter(item => !DEMO_USER_IDS.has(item.userId));
  database.departments = database.departments.filter(dept => dept.id !== 'louvor' || dept.name !== 'Louvor (exemplo)'
    || database.users.some(user => user.departmentId === dept.id) || database.events.some(event => event.departmentId === dept.id));
  for (const event of database.events) {
    event.assignments ||= {};
    for (const [role, userId] of Object.entries(event.assignments)) if (DEMO_USER_IDS.has(userId)) {
      event.assignments[role] = '';
      const scale = database.scales[scaleKey(event.departmentId, eventMonth(event))];
      if (scale) { scale.status = 'draft'; scale.publishedAt = null; }
    }
  }
  for (const [key, scale] of Object.entries(database.scales)) {
    if (!database.events.some(event => scaleKey(event.departmentId, eventMonth(event)) === key)) delete database.scales[key];
    else if (DEMO_USER_IDS.has(scale.responsibleUserId)) scale.responsibleUserId = null;
  }
  for (const dept of database.departments) dept.functions ||= structuredClone(DEFAULT_FUNCTIONS);
  for (const user of database.users) { user.active ??= true; user.skills ||= []; }
  // Fotos era equipe separada; agora combina com Live e Projetor.
  if ((database.schemaVersion || 0) < 6) for (const item of database.departments.find(dept => dept.id === 'multimedia')?.functions || []) if (item.id === 'photo') item.exclusive = false;
  database.demoVersion = LEGACY_DEMO_VERSION;
  database.schemaVersion = SCHEMA_VERSION;
}

function readLocalDatabase() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    const initial = seedDatabase();
    fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2), { mode: 0o600 });
    return initial;
  }
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch (error) { throw new Error(`Não foi possível ler ${DATA_FILE}: ${error.message}`); }
}

function writeLocalDatabase() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temp = `${DATA_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(db, null, 2), { mode: 0o600 });
  fs.renameSync(temp, DATA_FILE);
}

async function neonSql() {
  if (!neonClientPromise) neonClientPromise = import('@neondatabase/serverless').then(({ neon }) => neon(process.env.DATABASE_URL));
  return neonClientPromise;
}

async function refreshDatabase() {
  await readDatabase();
  if (!db.vapid) {
    db.vapid = push.createKeys();
    await persist();
  }
  if (db.vaultCheck) {
    // Com outra chave nada abre: parar aqui evita gravar por cima do que não deu para ler.
    if (!vault.opens(db.vaultCheck, 'check')) throw Object.assign(new Error('A chave de segurança (SESSION_SECRET) mudou e os dados protegidos não abrem. Volte a chave anterior no Vercel.'), { status: 503 });
  } else if (vault.enabled() && process.env.VERCEL_ENV !== 'preview') {
    await sealStoredPhotos();
    for (const user of db.users) {
      user.phone = vault.seal(user.phone || '', user.id);
      if (user.profile) user.profile = vault.seal(JSON.stringify(user.profile), user.id);
    }
    db.vaultCheck = vault.seal('ok', 'check');
    await persist();
  }
}
// Telefone, ficha e foto são gravados criptografados; a chave fica só nas variáveis do servidor.
function sealed(value, userId) { return db.vaultCheck ? vault.seal(value, userId) : value; }
function phoneOf(user) { return vault.open(user.phone || '', user.id); }
function profileOf(user) { return typeof user.profile === 'string' ? JSON.parse(vault.open(user.profile, user.id)) : user.profile || {}; }
function setPrivateData(user, phone, profile) {
  user.phone = sealed(phone, user.id);
  const text = JSON.stringify(profile);
  user.profile = db.vaultCheck ? vault.seal(text, user.id) : profile;
}
async function sealStoredPhotos() {
  if (!process.env.DATABASE_URL) {
    const folder = path.join(DATA_DIR, 'photos');
    for (const name of fs.existsSync(folder) ? fs.readdirSync(folder) : []) {
      const content = fs.readFileSync(path.join(folder, name));
      if (!vault.isSealed(content.toString('latin1', 0, 8))) fs.writeFileSync(path.join(folder, name), vault.seal(content.toString('base64'), path.parse(name).name), { mode: 0o600 });
    }
    return;
  }
  const sql = await neonSql();
  for (const row of await sql`SELECT user_id, content FROM escala_app_photos`) {
    if (!vault.isSealed(row.content)) await sql`UPDATE escala_app_photos SET content = ${vault.seal(row.content, row.user_id)} WHERE user_id = ${row.user_id} AND content = ${row.content}`;
  }
}

async function readDatabase() {
  if (!process.env.DATABASE_URL) {
    db = readLocalDatabase();
    dbVersion = 0;
    if (needsMigration(db)) {
      fs.copyFileSync(DATA_FILE, path.join(DATA_DIR, `store.backup-v${SCHEMA_VERSION}.json`));
      migrateDatabase(db);
      writeLocalDatabase();
    }
    return;
  }
  const sql = await neonSql();
  if (!neonSchemaReady) {
    await sql`CREATE TABLE IF NOT EXISTS escala_app_state (id integer PRIMARY KEY CHECK (id = 1), payload jsonb NOT NULL, version bigint NOT NULL DEFAULT 1)`;
    await sql`CREATE TABLE IF NOT EXISTS escala_app_backup (schema_version integer PRIMARY KEY, payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`;
    await sql`CREATE TABLE IF NOT EXISTS escala_app_photos (user_id text PRIMARY KEY, content text NOT NULL)`;
    neonSchemaReady = true;
  }
  let rows = await sql`SELECT payload, version FROM escala_app_state WHERE id = 1`;
  if (!rows.length) {
    const initial = seedDatabase();
    await sql`INSERT INTO escala_app_state (id, payload, version) VALUES (1, ${JSON.stringify(initial)}::jsonb, 1) ON CONFLICT (id) DO NOTHING`;
    rows = await sql`SELECT payload, version FROM escala_app_state WHERE id = 1`;
  }
  db = typeof rows[0].payload === 'string' ? JSON.parse(rows[0].payload) : rows[0].payload;
  dbVersion = Number(rows[0].version);
  if (needsMigration(db)) {
    await sql`INSERT INTO escala_app_backup (schema_version, payload) VALUES (${SCHEMA_VERSION}, ${JSON.stringify(db)}::jsonb) ON CONFLICT (schema_version) DO NOTHING`;
    migrateDatabase(db);
    await persist();
  }
}

async function persist() {
  if (!process.env.DATABASE_URL) { writeLocalDatabase(); return; }
  const sql = await neonSql();
  const rows = await sql`UPDATE escala_app_state SET payload = ${JSON.stringify(db)}::jsonb, version = version + 1 WHERE id = 1 AND version = ${dbVersion} RETURNING version`;
  if (!rows.length) throw Object.assign(new Error('Outra pessoa alterou os dados ao mesmo tempo. Atualize a página e tente novamente.'), { status: 503, code: 'VERSION_CONFLICT' });
  dbVersion = Number(rows[0].version);
}

// As fotos ficam fora do estado principal, que é lido inteiro a cada requisição.
function photoFile(userId) { return path.join(DATA_DIR, 'photos', `${userId}.jpg`); }
async function savePhoto(userId, photo) {
  const content = photo && sealed(photo.toString('base64'), userId);
  if (!process.env.DATABASE_URL) {
    if (!content) { fs.rmSync(photoFile(userId), { force: true }); return; }
    fs.mkdirSync(path.dirname(photoFile(userId)), { recursive: true });
    fs.writeFileSync(photoFile(userId), content, { mode: 0o600 });
    return;
  }
  const sql = await neonSql();
  if (!content) await sql`DELETE FROM escala_app_photos WHERE user_id = ${userId}`;
  else await sql`INSERT INTO escala_app_photos (user_id, content) VALUES (${userId}, ${content}) ON CONFLICT (user_id) DO UPDATE SET content = EXCLUDED.content`;
}
async function loadPhoto(userId) {
  if (!process.env.DATABASE_URL) return fs.existsSync(photoFile(userId)) ? Buffer.from(vault.open(fs.readFileSync(photoFile(userId), 'latin1'), userId), 'base64') : null;
  const sql = await neonSql();
  const rows = await sql`SELECT content FROM escala_app_photos WHERE user_id = ${userId}`;
  return rows.length ? Buffer.from(vault.open(rows[0].content, userId), 'base64') : null;
}
function readPhoto(value) {
  const match = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+=*)$/.exec(String(value || ''));
  const content = match && Buffer.from(match[1], 'base64');
  if (!content || content[0] !== 0xff || content[1] !== 0xd8 || content[2] !== 0xff) throw badRequest('Envie uma foto válida.');
  if (content.length > MAX_PHOTO_BYTES) throw badRequest('A foto ficou muito grande. Escolha outra.', 413);
  return content;
}

// A organização principal fica em departmentId/role/skills; as demais, em `extra`, onde só valem depois de aprovadas.
function membershipsOf(user) {
  return [{ departmentId: user.departmentId, role: user.role, skills: user.skills, primary: true },
    ...(user.extra || []).filter(item => item.status === 'active').map(item => ({ departmentId: item.departmentId, role: user.role === 'ti' ? 'ti' : item.role, skills: item.skills, primary: false }))];
}
function membershipOf(user, departmentId) { return membershipsOf(user).find(item => item.departmentId === departmentId); }
function pendingOf(user) { return (user.extra || []).filter(item => item.status === 'pending'); }
function setSkills(user, departmentId, skills) {
  if (user.departmentId === departmentId) user.skills = skills;
  else user.extra.find(item => item.departmentId === departmentId).skills = skills;
}
function rankIn(user, departmentId) { return user.role === 'ti' ? ACCESS_RANK.ti : ACCESS_RANK[membershipOf(user, departmentId)?.role] ?? -1; }

function publicUser(user, includePrivate = false, membership = membershipsOf(user)[0]) {
  const result = { id: user.id, name: user.name, departmentId: membership.departmentId, skills: membership.skills, role: membership.role, active: user.active !== false };
  if (includePrivate) Object.assign(result, {
    phone: phoneOf(user), username: user.username || '', hasLogin: Boolean(user.passwordHash), photo: user.photo || '', createdAt: user.createdAt, primary: membership.primary,
    organizations: membershipsOf(user).map(item => findDepartment(item.departmentId)?.name).filter(Boolean),
  });
  return result;
}

function isActive(user) { return user.active !== false; }
function isManager(user) { return membershipsOf(user).some(item => ACCESS_RANK[item.role] >= ACCESS_RANK.leader); }
function canInvite(user) { return membershipsOf(user).some(item => ACCESS_RANK[item.role] >= ACCESS_RANK.admin); }
function canManageDepartment(user, departmentId) { return rankIn(user, departmentId) >= ACCESS_RANK.leader; }
function canAdminDepartment(user, departmentId) { return rankIn(user, departmentId) >= ACCESS_RANK.admin; }
function canManagePerson(user, person) { return membershipsOf(person).some(item => canManageDepartment(user, item.departmentId)); }
function canSeeCard(user, person) { return user.id === person.id || canManagePerson(user, person) || pendingOf(person).some(item => canManageDepartment(user, item.departmentId)); }
function assignableRoles(user) { return user.role === 'ti' ? ['member', 'leader', 'admin', 'ti'] : canInvite(user) ? ['member', 'leader'] : []; }
function invitableRoles(user, departmentId) { return [[], ['member'], ['member', 'leader'], ['member', 'leader', 'admin']][rankIn(user, departmentId)] || []; }
// 'full' edita o cadastro inteiro (inclusive senha); 'membership', nível e funções nesta organização; 'skills', só as funções.
function editLevel(actor, target, departmentId) {
  if (!membershipOf(target, departmentId)) return null;
  if (actor.role === 'ti') return 'full';
  if (!canManageDepartment(actor, departmentId)) return null;
  if (actor.id === target.id) return 'skills';
  const targetRank = rankIn(target, departmentId);
  if (canAdminDepartment(actor, departmentId) && targetRank < ACCESS_RANK.admin) {
    // Quem define a senha entra na conta: só pode se também manda onde essa pessoa tem acesso de gestão.
    const controlsAccess = membershipsOf(target).every(item => item.role === 'member' || (canAdminDepartment(actor, item.departmentId) && ACCESS_RANK[item.role] < ACCESS_RANK.admin));
    return target.departmentId === departmentId && controlsAccess ? 'full' : 'membership';
  }
  return targetRank === ACCESS_RANK.member ? 'skills' : null;
}
function rankName(user, departmentId) { return user.role === 'ti' ? 'ti' : membershipOf(user, departmentId)?.role; }
function findDepartment(id) { return db.departments.find(dept => dept.id === id); }
function rolesOf(departmentId) { return (findDepartment(departmentId)?.functions || []).map(item => item.id); }
function peopleOf(departmentId) {
  return db.users.filter(isActive).flatMap(person => {
    const membership = membershipOf(person, departmentId);
    return membership ? [{ id: person.id, name: person.name, departmentId, skills: membership.skills }] : [];
  });
}
function scaleKey(departmentId, month) { return `${departmentId}|${month}`; }
function defaultResponsible(departmentId) {
  const managers = db.users.filter(person => isActive(person) && canManageDepartment(person, departmentId));
  return (managers.find(person => person.role !== 'ti') || managers.find(person => person.role === 'ti'))?.id || null;
}
function getScale(departmentId, month) {
  const key = scaleKey(departmentId, month);
  if (!db.scales[key]) db.scales[key] = { departmentId, month, status: 'draft', responsibleUserId: defaultResponsible(departmentId), updatedAt: new Date().toISOString() };
  return db.scales[key];
}
function monthIsValid(month) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(month || ''); }
function eventMonth(event) { return event.date.slice(0, 7); }
function assignedElsewhere(userId, event, role) {
  return db.events.some(other => other.date === event.date && other.departmentId === event.departmentId && rolesOf(event.departmentId).some(otherRole => !(other.id === event.id && otherRole === role) && other.assignments?.[otherRole] === userId));
}
function busyElsewhere(departmentId) {
  return db.events.filter(event => event.departmentId !== departmentId).flatMap(event => rolesOf(event.departmentId).filter(role => event.assignments?.[role]).map(role => ({ userId: event.assignments[role], date: event.date, departmentId: event.departmentId })));
}
function blocksFor(departmentId) { return [...db.availability, ...busyElsewhere(departmentId)]; }
function unavailable(userId, date) { return db.availability.some(item => item.userId === userId && item.date === date); }
function isPublished(event) { return db.scales[scaleKey(event.departmentId, eventMonth(event))]?.status === 'published'; }
// Um pedido de troca só vale enquanto a pessoa continua naquela vaga futura.
function openSwaps() {
  return (db.swaps || []).filter(swap => {
    const event = db.events.find(item => item.id === swap.eventId);
    return event && event.date >= saoPauloDate() && event.assignments?.[swap.role] === swap.userId;
  });
}
function swapConflict(userId, target, role, vacated) {
  const person = db.users.find(item => item.id === userId);
  const membership = person && isActive(person) && membershipOf(person, target.departmentId);
  if (!membership || !canServe(membership.skills, role)) return `${person?.name || 'A pessoa'} não faz essa função.`;
  const day = shortDate(target.date);
  if (unavailable(userId, target.date)) return `${person.name} avisou que não pode servir em ${day}.`;
  const elsewhere = busyElsewhere(target.departmentId).find(item => item.userId === userId && item.date === target.date);
  if (elsewhere) return `${person.name} já está na escala de ${findDepartment(elsewhere.departmentId)?.name} em ${day}.`;
  const sameDay = db.events.some(event => event.departmentId === target.departmentId && event.date === target.date
    && rolesOf(event.departmentId).some(item => event.assignments?.[item] === userId && !vacated.includes(`${event.id}|${item}`)));
  return sameDay ? `${person.name} já está em outra função em ${day}.` : '';
}
// Dias publicados em que a mesma função pode ser trocada, com o motivo quando não dá.
function swapOptions(source, role) {
  const userId = source.assignments?.[role];
  return db.events.filter(event => event.departmentId === source.departmentId && swapOpen(event) && event.date !== source.date && isPublished(event) && event.assignments?.[role] !== userId)
    .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time))
    .map(event => {
      const otherId = event.assignments?.[role] || '';
      const vacated = [`${source.id}|${role}`, `${event.id}|${role}`];
      return {
        eventId: event.id, date: event.date, time: event.time, name: event.name, personName: db.users.find(item => item.id === otherId)?.name || '',
        conflict: swapConflict(userId, event, role, vacated) || (otherId && swapConflict(otherId, source, role, vacated)) || '',
      };
    });
}
function saoPauloDate() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const part = Object.fromEntries(parts.map(item => [item.type, item.value]));
  return `${part.year}-${part.month}-${part.day}`;
}
function markDraft(departmentId, month) {
  const scale = getScale(departmentId, month);
  scale.status = 'draft';
  scale.publishedAt = null;
  scale.updatedAt = new Date().toISOString();
}

// Libera as vagas futuras que a pessoa não pode mais ocupar (saiu, mudou de organização ou de função).
function releaseInvalidAssignments(person) {
  let released = 0;
  for (const event of db.events) {
    if (event.date < saoPauloDate()) continue;
    for (const [role, personId] of Object.entries(event.assignments || {})) {
      if (personId !== person.id) continue;
      const membership = isActive(person) && membershipOf(person, event.departmentId);
      if (membership && canServe(membership.skills, role)) continue;
      event.assignments[role] = '';
      markDraft(event.departmentId, eventMonth(event));
      released++;
    }
  }
  return released;
}

function badRequest(message, status = 400) { return Object.assign(new Error(message), { status }); }

function sameName(value) { return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim(); }
function readName(body, current = null) {
  const name = String(body.name || '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 80) throw badRequest('Informe o nome completo.');
  if (name.split(/\s+/).length < 2) throw badRequest('Informe o nome completo, com nome e sobrenome.');
  // Quem já tinha um nome repetido continua podendo salvar o resto do cadastro.
  if (!current || sameName(current.name) !== sameName(name)) checkNameFree(name, current?.id);
  return name;
}
function checkNameFree(name, exceptId) {
  if (db.users.some(user => user.id !== exceptId && isActive(user) && sameName(user.name) === sameName(name))) throw badRequest('Já existe uma pessoa cadastrada com esse nome completo. Se for você, peça à liderança para criar seu login em Equipe. Se for outra pessoa, acrescente mais um sobrenome.', 409);
}

const MARITAL_STATUS = ['Solteiro(a)', 'Casado(a)', 'União estável', 'Divorciado(a)', 'Separado(a)', 'Viúvo(a)'];
function validCpf(cpf) {
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1+$/.test(cpf)) return false;
  return [9, 10].every(size => {
    const sum = [...cpf.slice(0, size)].reduce((total, digit, index) => total + digit * (size + 1 - index), 0);
    return (sum * 10) % 11 % 10 === Number(cpf[size]);
  });
}
function readPastDate(value, label) {
  if (!value) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value || value < '1900-01-01' || value > saoPauloDate()) throw badRequest(`Confira a ${label}.`);
  return value;
}
// Dados da ficha: todos opcionais. Só muda o que veio no pedido.
const PROFILE_FIELDS = {
  churchRole: value => value.slice(0, 60),
  churchRecord: value => value.slice(0, 30),
  baptismDate: value => readPastDate(value, 'data de batismo'),
  birthDate: value => readPastDate(value, 'data de nascimento'),
  birthplace: value => value.slice(0, 80),
  maritalStatus: value => { if (value && !MARITAL_STATUS.includes(value)) throw badRequest('Escolha um estado civil da lista.'); return value; },
  rg: value => { if (value && !/^[0-9A-Za-z.\-\/ ]{4,25}$/.test(value)) throw badRequest('Confira o RG.'); return value; },
  cpf: value => { const cpf = value.replace(/\D/g, ''); if (value && !validCpf(cpf)) throw badRequest('Confira o CPF.'); return cpf; },
};
function readProfile(body, current = {}) {
  const profile = { ...current };
  for (const [field, read] of Object.entries(PROFILE_FIELDS)) {
    if (body.profile?.[field] === undefined) continue;
    const value = read(String(body.profile[field] ?? '').trim());
    if (value) profile[field] = value; else delete profile[field];
  }
  return profile;
}
function readPhone(body, required) {
  const phone = String(body.phone || '').replace(/\D/g, '');
  if (!phone && !required) return '';
  if (phone.length < 10 || phone.length > 15) throw badRequest('Informe um telefone com DDD.');
  return phone;
}
function readUsername(body, exceptId = '') {
  const username = String(body.username || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,24}$/.test(username)) throw badRequest('O login deve ter de 3 a 24 letras sem acento, números, ponto, hífen ou sublinhado.');
  if (db.users.some(user => user.username === username && user.id !== exceptId)) throw badRequest('Esse login já está em uso.', 409);
  return username;
}
function readPassword(value, username = '') {
  const password = String(value || '');
  if (password.length < 8 || password.length > 200) throw badRequest('A senha precisa ter pelo menos 8 caracteres.');
  if (WEAK_PASSWORDS.includes(password.toLowerCase()) || password.toLowerCase() === username) throw badRequest('Essa senha é fácil de adivinhar. Escolha outra.');
  return password;
}
function readSkills(value, departmentId) {
  const skills = Array.isArray(value) ? [...new Set(value.map(String))] : [];
  const functions = findDepartment(departmentId)?.functions || [];
  if (skills.some(skill => !functions.some(item => item.id === skill))) throw badRequest('Escolha funções válidas desta organização.');
  const exclusive = functions.find(item => item.exclusive && skills.includes(item.id));
  if (exclusive && skills.length > 1) throw badRequest(`${exclusive.name} é uma equipe separada e não combina com outras funções.`);
  return skills;
}
function setPassword(target, password) {
  const secret = passwordRecord(password);
  target.passwordSalt = secret.salt;
  target.passwordHash = secret.hash;
  target.sessionVersion = (target.sessionVersion || 0) + 1;
}
function passwordMatches(user, password) {
  if (!user?.passwordHash) return false;
  const attempt = crypto.scryptSync(password, user.passwordSalt, 64);
  const expected = Buffer.from(user.passwordHash, 'hex');
  return attempt.length === expected.length && crypto.timingSafeEqual(attempt, expected);
}
const WEAK_PASSWORDS = ['admin', '123456', '12345678', '123456789', '1234567890', 'password', 'senha123', 'escala123', 'igreja123', 'iead1234'];
const weakPasswordCache = new Map();
function hasWeakPassword(user) {
  if (!weakPasswordCache.has(user.passwordHash)) weakPasswordCache.set(user.passwordHash, [user.username, ...WEAK_PASSWORDS.slice(0, 3)].some(word => passwordMatches(user, word)));
  return weakPasswordCache.get(user.passwordHash);
}
function readFunctions(value, current = []) {
  if (!Array.isArray(value) || !value.length) throw badRequest('Cadastre ao menos uma função.');
  if (value.length > 12) throw badRequest('Cada organização pode ter até 12 funções.');
  const seen = new Set();
  const usedColors = new Set(current.map(item => item.color));
  return value.map(input => {
    const name = String(input?.name || '').trim();
    if (name.length < 2 || name.length > 30) throw badRequest('Cada função precisa de um nome com 2 a 30 caracteres.');
    const key = name.toLocaleLowerCase('pt-BR');
    if (seen.has(key)) throw badRequest(`A função “${name}” está repetida.`);
    seen.add(key);
    const existing = current.find(item => item.id === input.id);
    if (existing) return { ...existing, name, exclusive: Boolean(input.exclusive) };
    const color = FUNCTION_COLORS.find(item => !usedColors.has(item)) || FUNCTION_COLORS[seen.size % FUNCTION_COLORS.length];
    usedColors.add(color);
    return { id: randomId('f'), name, color, exclusive: Boolean(input.exclusive) };
  });
}

function managersToNotify(departmentId) {
  const managers = db.users.filter(person => isActive(person) && canManageDepartment(person, departmentId));
  const local = managers.filter(person => person.role !== 'ti');
  return local.length ? local : managers;
}
// Chamar só depois de persist(): uma falha aqui não pode desfazer nem repetir o que a pessoa fez.
async function notify(messages) {
  const gone = new Set();
  await Promise.allSettled(messages.flatMap(({ person, ...message }) => (person.push || []).map(async subscription => {
    if (await push.send(subscription, message, db.vapid)) gone.add(subscription.endpoint);
  })));
  if (!gone.size) return;
  for (const person of db.users) if (person.push) person.push = person.push.filter(item => !gone.has(item.endpoint));
  await persist().catch(() => {});
}
function shortDate(date) { return `${date.slice(8)}/${date.slice(5, 7)}`; }
function assignmentsOf(person, events) {
  return events.flatMap(event => (findDepartment(event.departmentId)?.functions || []).filter(item => event.assignments?.[item.id] === person.id).map(item => ({ event, role: item.name })))
    .sort((a, b) => a.event.date.localeCompare(b.event.date) || a.event.time.localeCompare(b.event.time));
}
function publishedMessages(departmentId, month, events) {
  const department = findDepartment(departmentId).name;
  return db.users.filter(isActive).flatMap(person => {
    const mine = assignmentsOf(person, events.filter(event => event.date >= saoPauloDate()));
    if (!mine.length) return [];
    return [{ person, title: `Escala de ${department} publicada`, body: `Você serve em: ${mine.map(({ event, role }) => `${shortDate(event.date)} (${role})`).join(', ')}.\nPrecisa trocar? Peça pelo menos ${SWAP_MIN_DAYS} dias antes.`, tag: `escala-${departmentId}-${month}` }];
  });
}
// Horário de Brasília no formato AAAA-MM-DDTHH:MM, que pode ser comparado como texto.
function saoPauloTime(moment = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(moment).map(item => [item.type, item.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}
function addDays(date, days) { return new Date(Date.parse(`${date}T12:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10); }
function swapOpen(event) { return event.date >= addDays(saoPauloDate(), SWAP_MIN_DAYS); }
function remindersOf(person) { return { ...REMINDER_DEFAULTS, ...person.reminders }; }
function readReminders(body) {
  return Object.fromEntries(Object.entries(REMINDER_CHOICES).map(([key, choices]) => {
    const value = Number(body[key]);
    if (body[key] === null || body[key] === '' || !choices.includes(value)) throw badRequest('Escolha um horário de lembrete da lista.');
    return [key, value];
  }));
}
// Lembretes que já deram a hora e ainda não foram enviados. Só vale para escala publicada antes do horário:
// quem entra depois já recebe o aviso da publicação ou da troca.
function reminderMessages(now) {
  const today = now.slice(0, 10);
  const published = db.events.filter(event => event.date >= today && event.date <= addDays(today, 7) && isPublished(event));
  const due = (event, at) => at <= now && at >= saoPauloTime(new Date(db.scales[scaleKey(event.departmentId, eventMonth(event))].publishedAt || 0));
  const line = ({ event, role }) => `${event.time} · ${event.name} · ${role} (${findDepartment(event.departmentId).name})`;
  return db.users.filter(person => isActive(person) && person.push?.length).flatMap(person => {
    const mine = assignmentsOf(person, published);
    const choice = remindersOf(person);
    const messages = [];
    const add = (kind, date, items, title, extra = '') => {
      if (items.length) messages.push({ person, title, body: items.map(line).join('\n') + extra, tag: `lembrete-${date}`, ttl: 6 * 60 * 60, key: `${date}|${kind}|${person.id}` });
    };
    if (choice.earlyDays) {
      const date = addDays(today, choice.earlyDays);
      const items = mine.filter(({ event }) => event.date === date && due(event, `${today}T${String(choice.earlyHour).padStart(2, '0')}:00`));
      const limit = choice.earlyDays === SWAP_MIN_DAYS ? 'hoje' : `até ${shortDate(addDays(date, -SWAP_MIN_DAYS))}`;
      add('antes', date, items, `Lembrete: você serve em ${shortDate(date)}`, `\nPrecisa trocar? Peça ${limit}.`);
    }
    if (choice.eveHour) {
      const date = addDays(today, 1);
      add('vespera', date, mine.filter(({ event }) => event.date === date && due(event, `${today}T${String(choice.eveHour).padStart(2, '0')}:00`)), `Amanhã, ${shortDate(date)}, você está na escala`);
    }
    if (choice.hoursBefore) {
      for (const time of new Set(mine.filter(({ event }) => event.date === today).map(({ event }) => event.time))) {
        // Nunca antes das 6h, para não acordar ninguém de madrugada.
        const at = [`${today}T06:00`, new Date(Date.parse(`${today}T${time}:00Z`) - choice.hoursBefore * 60 * 60 * 1000).toISOString().slice(0, 16)].sort().at(-1);
        add(`hoje-${time}`, today, mine.filter(({ event }) => event.date === today && event.time === time && now < `${today}T${time}` && due(event, at)), `Hoje você está na escala, às ${time}`);
      }
    }
    return messages;
  }).filter(message => !db.reminded?.[message.key]);
}
async function sendReminders() {
  // A prévia usa o mesmo banco do site e não deve avisar ninguém.
  if (process.env.VERCEL_ENV === 'preview') return;
  const messages = reminderMessages(saoPauloTime());
  if (!messages.length) return;
  // Marca antes de enviar: assim o mesmo lembrete nunca sai duas vezes.
  const today = saoPauloDate();
  db.reminded = Object.fromEntries([...Object.entries(db.reminded || {}).filter(([key]) => key.slice(0, 10) >= today), ...messages.map(message => [message.key, 1])]);
  await persist();
  await notify(messages.map(({ key, ...message }) => message));
}

function inviteProblem(invite) {
  if (!invite) return 'Este convite não existe ou foi cancelado. Peça um novo link.';
  if (Date.parse(invite.expiresAt) < Date.now()) return 'Este convite venceu. Peça um novo link.';
  if (invite.maxUses && invite.uses >= invite.maxUses) return 'Este convite já foi usado. Peça um novo link.';
  if (!findDepartment(invite.departmentId)) return 'A organização deste convite não existe mais.';
  return null;
}
function canSeeInvite(user, invite) {
  return invitableRoles(user, invite.departmentId).includes(invite.role);
}

function loginKey(req, username) {
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || '';
  return `${ip}|${username}`;
}
function loginBlocked(key) {
  const entry = loginFailures.get(key);
  if (entry && entry.until < Date.now()) loginFailures.delete(key);
  return (loginFailures.get(key)?.count || 0) >= LOGIN_MAX_FAILURES;
}
function registerLoginFailure(key) {
  if (loginFailures.size > 5000) loginFailures.clear();
  const entry = loginFailures.get(key) || { count: 0, until: Date.now() + LOGIN_WINDOW_MS };
  entry.count++;
  loginFailures.set(key, entry);
}

function parseCookies(header = '') {
  return Object.fromEntries(header.split(';').map(part => part.trim()).filter(Boolean).map(part => {
    const index = part.indexOf('=');
    return [part.slice(0, index), decodeURIComponent(part.slice(index + 1))];
  }));
}

function currentUser(req) {
  const token = parseCookies(req.headers.cookie).sid;
  if (!token || !SESSION_SECRET) return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest();
  let received;
  try { received = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!session.sub || session.exp < Date.now()) return null;
    const user = db.users.find(entry => entry.id === session.sub);
    return user && isActive(user) && (session.v || 0) === (user.sessionVersion || 0) ? user : null;
  } catch { return null; }
}

function setSession(res, user) {
  if (!SESSION_SECRET) throw Object.assign(new Error('Configure SESSION_SECRET no projeto.'), { status: 503 });
  const payload = Buffer.from(JSON.stringify({ sub: user.id, v: user.sessionVersion || 0, exp: Date.now() + SESSION_MS })).toString('base64url');
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const token = `${payload}.${signature}`;
  const secure = process.env.NODE_ENV === 'production' || process.env.VERCEL ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(SESSION_MS / 1000)}${secure}`);
}

function clearSession(res) {
  const secure = process.env.NODE_ENV === 'production' || process.env.VERCEL ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`);
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}

function fail(res, status, message) { sendJson(res, status, { error: message }); }

function readBody(req) {
  if (req.body !== undefined) {
    if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
    try { return Promise.resolve(JSON.parse(String(req.body))); } catch { return Promise.reject(Object.assign(new Error('Formato de dados inválido.'), { status: 400 })); }
  }
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1024 * 1024) { reject(Object.assign(new Error('A solicitação é muito grande.'), { status: 413 })); req.destroy(); }
    });
    req.on('end', () => {
      if (!body) return resolve({});
      try { resolve(JSON.parse(body)); } catch { reject(Object.assign(new Error('Formato de dados inválido.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function scopedBootstrap(user) {
  const inScope = departmentId => user.role === 'ti' || Boolean(membershipOf(user, departmentId));
  const manages = departmentId => canManageDepartment(user, departmentId);
  const departments = db.departments.filter(dept => inScope(dept.id));
  const rows = db.users.flatMap(person => membershipsOf(person).filter(item => inScope(item.departmentId)).map(item => ({
    ...publicUser(person, manages(item.departmentId), item), ...(manages(item.departmentId) ? { editLevel: editLevel(user, person, item.departmentId) } : {}),
  })));
  // Quem monta a escala pode indicar um TI como responsável, mesmo de outra organização.
  if (isManager(user)) for (const person of db.users) if (person.role === 'ti' && !rows.some(row => row.id === person.id)) rows.push(publicUser(person));
  return {
    user: {
      ...publicUser(user, true),
      memberships: [...membershipsOf(user).map(item => ({ ...item, status: 'active' })), ...pendingOf(user).map(({ departmentId, skills }) => ({ departmentId, skills, status: 'pending' }))]
        .map(item => ({ ...item, name: findDepartment(item.departmentId)?.name || '' })),
    },
    departments,
    access: Object.fromEntries(departments.map(dept => [dept.id, user.role === 'ti' ? 'ti' : membershipOf(user, dept.id).role])),
    organizations: db.departments.map(({ id, name, functions }) => ({ id, name, functions })),
    users: rows,
    requests: db.users.filter(isActive).flatMap(person => pendingOf(person).filter(item => manages(item.departmentId)).map(item => ({ ...publicUser(person, true), departmentId: item.departmentId, skills: item.skills, role: 'member', requestedAt: item.requestedAt }))),
    // O membro vê o evento assim que é cadastrado; os nomes, só depois de publicar.
    events: db.events.filter(event => inScope(event.departmentId)).map(event => (manages(event.departmentId) || isPublished(event) ? event : { ...event, assignments: {} })),
    swaps: openSwaps().flatMap(swap => {
      const event = db.events.find(item => item.id === swap.eventId);
      const person = db.users.find(item => item.id === swap.userId);
      const canResolve = manages(event.departmentId);
      if (!canResolve && swap.userId !== user.id) return [];
      return [{ ...swap, canResolve, user: { ...publicUser(person), role: rankName(person, event.departmentId), photo: canSeeCard(user, person) ? person.photo || '' : '' } }];
    }),
    scales: Object.values(db.scales).filter(scale => inScope(scale.departmentId) && (manages(scale.departmentId) || scale.status === 'published')),
    availability: db.availability.flatMap(item => {
      const person = db.users.find(entry => entry.id === item.userId);
      if (!person || !(item.userId === user.id || canManagePerson(user, person))) return [];
      return [{ ...item, canResolve: canManagePerson(user, person), user: { ...publicUser(person), photo: canSeeCard(user, person) ? person.photo || '' : '', organizations: membershipsOf(person).filter(entry => inScope(entry.departmentId)).map(entry => findDepartment(entry.departmentId)?.name) } }];
    }),
    invites: db.invites.filter(invite => canSeeInvite(user, invite) && !inviteProblem(invite)),
    isManager: isManager(user),
    canInvite: canInvite(user),
    canManageOrganizations: user.role === 'ti',
    assignableRoles: assignableRoles(user),
    invitableRoles: Object.fromEntries(departments.map(dept => [dept.id, invitableRoles(user, dept.id)])),
    pushKey: db.vapid.publicKey,
    reminders: remindersOf(user),
    swapFrom: addDays(saoPauloDate(), SWAP_MIN_DAYS),
  };
}

function validateEventInput(body, departmentId) {
  const name = String(body.name || '').trim();
  const date = String(body.date || '');
  const time = String(body.time || '18:30');
  if (name.length < 2 || name.length > 80) return 'O nome do evento deve ter de 2 a 80 caracteres.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00`))) return 'Informe uma data válida.';
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return 'Informe um horário válido.';
  if (!findDepartment(departmentId)) return 'Organização inválida.';
  return null;
}

function repeatedEvent(body, departmentId, exceptId = '') {
  return db.events.some(event => event.id !== exceptId && event.departmentId === departmentId && event.date === body.date && event.time === (body.time || '18:30') && sameName(event.name) === sameName(String(body.name)));
}

function randomId(prefix) { return `${prefix}-${crypto.randomBytes(7).toString('hex')}`; }

async function handleApi(req, res, url) {
  if (process.env.VERCEL && (!process.env.DATABASE_URL || !SESSION_SECRET)) return fail(res, 503, 'Configure DATABASE_URL e SESSION_SECRET nas variáveis do projeto Vercel.');
  await refreshDatabase();
  const method = req.method;
  const route = url.pathname;

  if (route === '/api/cron/reminders' && method === 'GET') {
    if (process.env.CRON_SECRET && req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) return fail(res, 401, 'Não autorizado.');
    await sendReminders();
    return sendJson(res, 200, { ok: true });
  }

  const publicInvite = route.match(/^\/api\/invites\/([a-zA-Z0-9_-]+)$/);
  if (publicInvite && method === 'GET') {
    const invite = db.invites.find(entry => entry.token === publicInvite[1]);
    const problem = inviteProblem(invite);
    if (problem) return fail(res, 404, problem);
    const department = findDepartment(invite.departmentId);
    return sendJson(res, 200, { role: invite.role, department: { id: department.id, name: department.name, functions: department.functions } });
  }

  if (route === '/api/signup' && method === 'POST') {
    const body = await readBody(req);
    const invite = db.invites.find(entry => entry.token === String(body.invite || ''));
    const problem = inviteProblem(invite);
    if (problem) return fail(res, 403, problem);
    const person = {
      id: randomId('u'), name: readName(body), username: readUsername(body), departmentId: invite.departmentId,
      skills: readSkills(body.skills, invite.departmentId), role: invite.role, active: true, createdAt: new Date().toISOString(),
    };
    setPrivateData(person, readPhone(body, true), readProfile(body));
    setPassword(person, readPassword(body.password, person.username));
    db.users.push(person);
    invite.uses++;
    await persist();
    setSession(res, person);
    return sendJson(res, 201, { user: publicUser(person) });
  }

  if (route === '/api/login' && method === 'POST') {
    const body = await readBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const key = loginKey(req, username);
    if (loginBlocked(key)) return fail(res, 429, 'Muitas tentativas de entrada. Aguarde 15 minutos e tente de novo.');
    const user = username ? db.users.find(entry => entry.username === username && isActive(entry)) : null;
    if (!passwordMatches(user, String(body.password || ''))) {
      registerLoginFailure(key);
      return fail(res, 401, 'Login ou senha incorretos.');
    }
    loginFailures.delete(key);
    setSession(res, user);
    return sendJson(res, 200, { user: publicUser(user) });
  }

  if (route === '/api/logout' && method === 'POST') {
    clearSession(res);
    return sendJson(res, 200, { ok: true });
  }

  const user = currentUser(req);
  if (route === '/api/me' && method === 'GET') {
    if (!user) return fail(res, 401, 'Entre na sua conta.');
    // Reforço do agendamento: quem abre o app também dispara os lembretes que já deram a hora.
    await sendReminders();
    return sendJson(res, 200, scopedBootstrap(user));
  }
  if (!user) return fail(res, 401, 'Entre na sua conta.');

  const manager = isManager(user);

  if (route === '/api/account' && method === 'PUT') {
    const body = await readBody(req);
    user.name = readName(body, user);
    setPrivateData(user, readPhone(body, false), readProfile(body, profileOf(user)));
    const username = body.username === undefined ? user.username : readUsername(body, user.id);
    if (body.newPassword || username !== user.username) {
      if (!passwordMatches(user, String(body.currentPassword || ''))) return fail(res, 403, 'Para mudar o login ou a senha, informe a senha atual correta.');
      user.username = username;
      if (body.newPassword) setPassword(user, readPassword(body.newPassword, user.username));
    }
    await persist();
    setSession(res, user);
    return sendJson(res, 200, { user: publicUser(user, true) });
  }

  if (route === '/api/users' && method === 'POST') {
    if (!canInvite(user)) return fail(res, 403, 'Só administrador ou TI pode acrescentar pessoas.');
    const body = await readBody(req);
    const departmentId = String(body.departmentId || user.departmentId);
    if (!findDepartment(departmentId) || !canAdminDepartment(user, departmentId)) return fail(res, 403, 'Você não administra essa organização.');
    const role = String(body.role || 'member');
    if (!assignableRoles(user).includes(role)) return fail(res, 403, 'Você não pode criar esse nível de acesso.');
    const person = { id: randomId('u'), name: readName(body), username: '', departmentId, skills: readSkills(body.skills, departmentId), role, active: true, createdAt: new Date().toISOString() };
    setPrivateData(person, readPhone(body, false), readProfile(body));
    if (body.username || body.password) {
      person.username = readUsername(body);
      setPassword(person, readPassword(body.password, person.username));
    } else if (role !== 'member') return fail(res, 400, 'Defina login e senha para quem vai administrar a escala.');
    db.users.push(person);
    await persist();
    return sendJson(res, 201, publicUser(person, true));
  }

  const userRoute = route.match(/^\/api\/users\/([a-zA-Z0-9-]+)(\/active)?$/);
  if (userRoute && method === 'PUT') {
    const target = db.users.find(person => person.id === userRoute[1]);
    if (!target) return fail(res, 404, 'Pessoa não encontrada.');
    const body = await readBody(req);
    const membershipId = String(body.membershipId || target.departmentId);
    const level = editLevel(user, target, membershipId);
    if (!level) return fail(res, 403, 'Você não pode alterar essa pessoa.');
    const primary = membershipId === target.departmentId;
    if (userRoute[2]) {
      if (level === 'skills') return fail(res, 403, 'Só administrador ou TI pode remover pessoas.');
      if (target.id === user.id && primary) return fail(res, 409, 'Você não pode remover a própria conta.');
      const others = membershipsOf(target).filter(item => !item.primary);
      if (body.active) {
        if (level !== 'full') return fail(res, 403, 'Você não pode reativar essa pessoa.');
        checkNameFree(target.name, target.id);
        target.active = true;
      } else if (!primary) target.extra = target.extra.filter(item => item.departmentId !== membershipId);
      else if (others.length && target.role !== 'ti') {
        // Continua nas outras organizações: a próxima vira a principal.
        const [next] = others;
        Object.assign(target, { departmentId: next.departmentId, role: next.role, skills: next.skills });
        target.extra = target.extra.filter(item => item.departmentId !== next.departmentId);
      } else {
        target.active = false;
        target.push = [];
        target.extra = [];
        target.sessionVersion = (target.sessionVersion || 0) + 1;
      }
    } else if (level === 'skills') {
      setSkills(target, membershipId, readSkills(body.skills, membershipId));
    } else {
      const departmentId = primary && level === 'full' ? String(body.departmentId || membershipId) : membershipId;
      if (!findDepartment(departmentId) || !canAdminDepartment(user, departmentId)) return fail(res, 403, 'Você não administra essa organização.');
      const role = String(body.role || membershipOf(target, membershipId).role);
      if (target.id === user.id && role !== rankName(user, membershipId)) return fail(res, 409, 'Você não pode mudar o próprio nível de acesso.');
      if (!assignableRoles(user).includes(role)) return fail(res, 403, 'Você não pode definir esse nível de acesso.');
      if (!primary && role === 'ti' && target.role !== 'ti') return fail(res, 400, 'Defina o acesso de TI na organização principal da pessoa.');
      const skills = readSkills(body.skills, departmentId);
      if (level === 'full') {
        target.name = readName(body, target);
        setPrivateData(target, readPhone(body, false), readProfile(body, profileOf(target)));
        if (body.username || target.username || body.password) target.username = readUsername(body, target.id);
        if (body.password) setPassword(target, readPassword(body.password, target.username));
        if (target.username && !target.passwordHash) return fail(res, 400, 'Defina também uma senha para esse login.');
      }
      if (role !== 'member' && !target.passwordHash) return fail(res, 400, 'Defina login e senha para quem vai administrar a escala.');
      if (primary) {
        if (departmentId !== target.departmentId) target.extra = (target.extra || []).filter(item => item.departmentId !== departmentId);
        Object.assign(target, { departmentId, skills, role });
      } else Object.assign(target.extra.find(item => item.departmentId === membershipId), { skills, role: target.role === 'ti' ? 'member' : role });
    }
    const released = releaseInvalidAssignments(target);
    await persist();
    if (target.id === user.id) setSession(res, target);
    return sendJson(res, 200, { user: publicUser(target, true), released });
  }

  // A ficha sai do servidor só quando alguém autorizado abre, com RG e CPF mascarados; o número inteiro exige um segundo pedido.
  const profileRoute = route.match(/^\/api\/users\/([a-zA-Z0-9-]+)\/profile$/);
  if (profileRoute && method === 'GET') {
    const target = db.users.find(person => person.id === profileRoute[1]);
    if (!target || !canSeeCard(user, target)) return fail(res, 404, 'Ficha não encontrada.');
    if (target.id !== user.id && hasWeakPassword(user)) return fail(res, 403, 'Sua senha é fácil de adivinhar. Troque em Minha conta para poder ver as fichas.');
    const profile = profileOf(target);
    if (url.searchParams.get('documents') !== '1') for (const field of ['rg', 'cpf']) if (profile[field]) profile[field] = `••••••${profile[field].slice(-2)}`;
    return sendJson(res, 200, profile);
  }

  const photoRoute = route.match(/^\/api\/users\/([a-zA-Z0-9-]+)\/photo$/);
  if (photoRoute && method === 'GET') {
    const target = db.users.find(person => person.id === photoRoute[1]);
    const content = target?.photo && canSeeCard(user, target) ? await loadPhoto(target.id) : null;
    if (!content) return fail(res, 404, 'Foto não encontrada.');
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': content.length, 'Cache-Control': 'private, max-age=604800', Vary: 'Cookie', 'X-Content-Type-Options': 'nosniff' });
    return res.end(content);
  }

  if (route === '/api/account/photo' && method === 'PUT') {
    const body = await readBody(req);
    const content = body.image ? readPhoto(body.image) : null;
    await savePhoto(user.id, content);
    user.photo = content ? randomId('p') : '';
    await persist();
    return sendJson(res, 200, { photo: user.photo });
  }

  if (route === '/api/push' && ['PUT', 'DELETE'].includes(method)) {
    const body = await readBody(req);
    const endpoint = String(body.endpoint || '');
    const subscription = method === 'PUT' ? push.readSubscription(body) : null;
    if (method === 'PUT' && !subscription) return fail(res, 400, 'Este navegador não oferece notificações compatíveis.');
    // Um aparelho avisa só quem está usando a conta nele.
    for (const person of db.users) if (person.push && (method === 'PUT' || person.id === user.id)) person.push = person.push.filter(item => item.endpoint !== endpoint);
    if (subscription) user.push = [...(user.push || []), subscription].slice(-MAX_DEVICES);
    await persist();
    if (subscription) await notify([{ person: { push: [subscription] }, title: 'Notificações ativadas', body: 'Você vai receber aqui os avisos da sua escala.', tag: 'teste' }]);
    return sendJson(res, 200, { ok: true });
  }

  if (route === '/api/reminders' && method === 'PUT') {
    user.reminders = readReminders(await readBody(req));
    await persist();
    return sendJson(res, 200, user.reminders);
  }

  if (route === '/api/memberships' && method === 'POST') {
    const body = await readBody(req);
    const departmentId = String(body.departmentId || '');
    if (!findDepartment(departmentId)) return fail(res, 400, 'Escolha uma organização.');
    if (user.departmentId === departmentId || user.extra?.some(item => item.departmentId === departmentId)) return fail(res, 409, 'Você já está ou já pediu para entrar nessa organização.');
    const skills = readSkills(body.skills, departmentId);
    // O TI já administra todas as organizações; para os demais, alguém da gestão confirma antes.
    const status = user.role === 'ti' ? 'active' : 'pending';
    user.extra = [...(user.extra || []), { departmentId, skills, role: 'member', status, requestedAt: new Date().toISOString() }];
    await persist();
    if (status === 'pending') await notify(managersToNotify(departmentId).map(person => ({ person, title: 'Pedido para entrar', body: `${user.name} quer entrar em ${findDepartment(departmentId).name}. Confira em Equipe.` })));
    return sendJson(res, 201, { status });
  }

  const membershipRoute = route.match(/^\/api\/memberships\/([a-zA-Z0-9-]+)(?:\/([a-zA-Z0-9-]+))?$/);
  if (membershipRoute && method === 'DELETE' && !membershipRoute[2]) {
    if (!user.extra?.some(item => item.departmentId === membershipRoute[1])) return fail(res, 404, 'Só dá para sair de uma organização adicional. Para sair da principal, fale com a gestão.');
    user.extra = user.extra.filter(item => item.departmentId !== membershipRoute[1]);
    const released = releaseInvalidAssignments(user);
    await persist();
    return sendJson(res, 200, { released });
  }
  if (membershipRoute && method === 'PUT' && membershipRoute[2]) {
    const [, departmentId, userId] = membershipRoute;
    if (!canManageDepartment(user, departmentId)) return fail(res, 403, 'Você não administra essa organização.');
    const target = db.users.find(person => person.id === userId && isActive(person));
    const request = target && pendingOf(target).find(item => item.departmentId === departmentId);
    if (!request) return fail(res, 404, 'Esse pedido não existe mais.');
    const body = await readBody(req);
    if (body.approve === true) Object.assign(request, { status: 'active', role: 'member', approvedById: user.id, approvedAt: new Date().toISOString() });
    else target.extra = target.extra.filter(item => item !== request);
    await persist();
    if (body.approve === true) await notify([{ person: target, title: 'Entrada confirmada', body: `Você já pode ver a escala de ${findDepartment(departmentId).name}.` }]);
    return sendJson(res, 200, { ok: true });
  }

  if (route === '/api/invites' && method === 'POST') {
    const body = await readBody(req);
    const departmentId = String(body.departmentId || user.departmentId);
    if (!findDepartment(departmentId) || !canManageDepartment(user, departmentId)) return fail(res, 403, 'Só líder, administrador ou TI pode convidar para esta organização.');
    const role = String(body.role || 'member');
    if (!invitableRoles(user, departmentId).includes(role)) return fail(res, 403, 'Você não pode convidar para esse nível de acesso.');
    const days = [1, 7, 30].includes(Number(body.days)) ? Number(body.days) : 7;
    // Link reutilizável só para membros: um link de gestor repassado daria acesso a qualquer um.
    const maxUses = role === 'member' && body.multiple ? 0 : 1;
    const invite = { id: randomId('i'), token: crypto.randomBytes(24).toString('base64url'), departmentId, role, maxUses, uses: 0, createdById: user.id, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + days * DAY_MS).toISOString() };
    db.invites = db.invites.filter(entry => !inviteProblem(entry) || Date.parse(entry.expiresAt) > Date.now() - 30 * DAY_MS);
    db.invites.push(invite);
    await persist();
    return sendJson(res, 201, invite);
  }

  if (publicInvite && method === 'DELETE') {
    const invite = db.invites.find(entry => entry.id === publicInvite[1]);
    if (!invite || !canSeeInvite(user, invite)) return fail(res, 404, 'Convite não encontrado.');
    db.invites = db.invites.filter(entry => entry !== invite);
    await persist();
    return sendJson(res, 200, { ok: true });
  }

  const organizationRoute = route.match(/^\/api\/organizations(?:\/([a-zA-Z0-9-]+))?$/);
  if (organizationRoute && ['POST', 'PUT', 'DELETE'].includes(method)) {
    const department = organizationRoute[1] ? findDepartment(organizationRoute[1]) : null;
    if (organizationRoute[1] && !department) return fail(res, 404, 'Organização não encontrada.');
    if (method === 'PUT' && department) {
      if (!canManageDepartment(user, department.id)) return fail(res, 403, 'Só líder, administrador ou TI pode alterar as funções.');
    } else if (user.role !== 'ti') return fail(res, 403, 'Só TI pode criar ou excluir organizações.');

    if (method === 'DELETE' && department) {
      if (db.users.some(person => membershipOf(person, department.id)) || db.events.some(event => event.departmentId === department.id)) return fail(res, 409, 'Essa organização tem pessoas ou eventos. Mova as pessoas e exclua os eventos antes.');
      db.departments = db.departments.filter(entry => entry !== department);
      db.invites = db.invites.filter(invite => invite.departmentId !== department.id);
      for (const person of db.users) if (person.extra) person.extra = person.extra.filter(item => item.departmentId !== department.id);
      for (const [key, scale] of Object.entries(db.scales)) if (scale.departmentId === department.id) delete db.scales[key];
      await persist();
      return sendJson(res, 200, { ok: true });
    }

    if ((method === 'POST') === Boolean(department)) return fail(res, 405, 'Método não permitido.');
    const body = await readBody(req);
    // O líder cuida das funções; o nome da organização fica com administrador e TI.
    const name = department && !canAdminDepartment(user, department.id) ? department.name : String(body.name || '').trim();
    if (name.length < 2 || name.length > 50) return fail(res, 400, 'O nome da organização deve ter de 2 a 50 caracteres.');
    if (db.departments.some(entry => entry !== department && entry.name.toLocaleLowerCase('pt-BR') === name.toLocaleLowerCase('pt-BR'))) return fail(res, 409, 'Já existe uma organização com esse nome.');
    const functions = readFunctions(body.functions, department?.functions);
    if (!department) {
      const created = { id: randomId('d'), name, functions };
      db.departments.push(created);
      await persist();
      return sendJson(res, 201, created);
    }
    department.name = name;
    department.functions = functions;
    let released = 0;
    const keep = skill => functions.some(item => item.id === skill);
    for (const person of db.users) {
      if (person.departmentId === department.id) person.skills = person.skills.filter(keep);
      for (const item of person.extra || []) if (item.departmentId === department.id) item.skills = item.skills.filter(keep);
      released += releaseInvalidAssignments(person);
    }
    await persist();
    return sendJson(res, 200, { ...department, released });
  }

  if (route === '/api/events' && method === 'POST') {
    if (!manager) return fail(res, 403, 'Só líder, administrador ou TI pode cadastrar eventos.');
    const body = await readBody(req);
    const departmentId = String(body.departmentId || user.departmentId);
    const invalid = validateEventInput(body, departmentId);
    if (invalid) return fail(res, 400, invalid);
    if (!canManageDepartment(user, departmentId)) return fail(res, 403, 'Você não administra essa organização.');
    if (repeatedEvent(body, departmentId)) return fail(res, 409, 'Esse evento já está cadastrado nesse dia. Toda a organização já consegue ver.');
    const event = { id: randomId('e'), name: String(body.name).trim(), date: body.date, time: body.time || '18:30', departmentId, assignments: {} };
    db.events.push(event);
    markDraft(departmentId, eventMonth(event));
    await persist();
    return sendJson(res, 201, event);
  }

  const eventRoute = route.match(/^\/api\/events\/([a-zA-Z0-9-]+)$/);
  if (eventRoute && method === 'PUT') {
    if (!manager) return fail(res, 403, 'Só líder, administrador ou TI pode editar eventos.');
    const event = db.events.find(entry => entry.id === eventRoute[1]);
    if (!event || !canManageDepartment(user, event.departmentId)) return fail(res, 404, 'Evento não encontrado.');
    const body = await readBody(req);
    const invalid = validateEventInput(body, String(body.departmentId || event.departmentId));
    if (invalid) return fail(res, 400, invalid);
    if (!canManageDepartment(user, String(body.departmentId || event.departmentId))) return fail(res, 403, 'Você não administra essa organização.');
    if (repeatedEvent(body, String(body.departmentId || event.departmentId), event.id)) return fail(res, 409, 'Já existe um evento com esse nome nesse dia.');
    const beforeMonth = eventMonth(event);
    event.name = String(body.name).trim();
    event.date = body.date;
    event.time = body.time || '18:30';
    const nextDepartment = String(body.departmentId || event.departmentId);
    if (nextDepartment !== event.departmentId || eventMonth(event) !== beforeMonth) event.assignments = {};
    const oldDepartment = event.departmentId;
    event.departmentId = nextDepartment;
    markDraft(oldDepartment, beforeMonth);
    markDraft(event.departmentId, eventMonth(event));
    for (const role of rolesOf(event.departmentId)) {
      const personId = event.assignments[role];
      if (personId && (assignedElsewhere(personId, event, role) || blocksFor(event.departmentId).some(item => item.userId === personId && item.date === event.date))) event.assignments[role] = '';
    }
    await persist();
    return sendJson(res, 200, event);
  }

  if (eventRoute && method === 'DELETE') {
    if (!manager) return fail(res, 403, 'Só líder, administrador ou TI pode excluir eventos.');
    const index = db.events.findIndex(entry => entry.id === eventRoute[1]);
    if (index < 0 || !canManageDepartment(user, db.events[index].departmentId)) return fail(res, 404, 'Evento não encontrado.');
    const [event] = db.events.splice(index, 1);
    markDraft(event.departmentId, eventMonth(event));
    await persist();
    return sendJson(res, 200, { ok: true });
  }

  const assignmentRoute = route.match(/^\/api\/events\/([a-zA-Z0-9-]+)\/assignment$/);
  if (assignmentRoute && method === 'PUT') {
    if (!manager) return fail(res, 403, 'Só líder, administrador ou TI pode editar a escala.');
    const event = db.events.find(entry => entry.id === assignmentRoute[1]);
    if (!event || !canManageDepartment(user, event.departmentId)) return fail(res, 404, 'Evento não encontrado.');
    const body = await readBody(req);
    const role = String(body.role || '');
    const personId = String(body.personId || '');
    if (!rolesOf(event.departmentId).includes(role)) return fail(res, 400, 'Função inválida.');
    const previousPersonId = event.assignments?.[role] || '';
    let replacement = '';
    if (personId) {
      const person = db.users.find(entry => entry.id === personId);
      const membership = person && isActive(person) && membershipOf(person, event.departmentId);
      if (!membership || !canServe(membership.skills, role)) return fail(res, 400, 'Essa pessoa não está habilitada para essa função nesta organização.');
      if (assignedElsewhere(person.id, event, role)) return fail(res, 409, 'Essa pessoa já está em outra função na mesma data.');
      const busy = busyElsewhere(event.departmentId).find(item => item.userId === person.id && item.date === event.date);
      if (busy) return fail(res, 409, `${person.name} já está na escala de ${findDepartment(busy.departmentId)?.name} nessa data.`);
      if (unavailable(person.id, event.date)) return fail(res, 409, 'Essa pessoa avisou que não pode servir nessa data.');
      replacement = personId;
    } else replacement = nextCandidate({ event, role, people: peopleOf(event.departmentId), roles: rolesOf(event.departmentId), events: db.events, availability: blocksFor(event.departmentId), excludeUserId: previousPersonId });
    event.assignments = event.assignments || {};
    event.assignments[role] = replacement;
    const month = eventMonth(event);
    const deptPeople = peopleOf(event.departmentId);
    const reservedEvents = db.events.filter(item => item.departmentId === event.departmentId && eventMonth(item) === month && item.date <= event.date);
    const futureEvents = db.events.filter(item => item.departmentId === event.departmentId && eventMonth(item) === month && item.date > event.date);
    const rebalance = suggestAssignments({ events: futureEvents, people: deptPeople, roles: rolesOf(event.departmentId), availability: blocksFor(event.departmentId), reservedEvents });
    for (const suggested of rebalance) db.events.find(item => item.id === suggested.id).assignments = suggested.assignments;
    markDraft(event.departmentId, eventMonth(event));
    await persist();
    return sendJson(res, 200, { event, previousPersonId, replacement, rebalancedEvents: futureEvents.length });
  }

  const suggestRoute = route.match(/^\/api\/scales\/(\d{4}-\d{2})\/([a-zA-Z0-9-]+)\/suggest$/);
  if (suggestRoute && method === 'POST') {
    if (!manager) return fail(res, 403, 'Só líder, administrador ou TI pode sugerir escalas.');
    const [, month, departmentId] = suggestRoute;
    if (!monthIsValid(month) || !canManageDepartment(user, departmentId) || !findDepartment(departmentId)) return fail(res, 400, 'Mês ou organização inválida.');
    const events = db.events.filter(event => event.departmentId === departmentId && eventMonth(event) === month).sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
    if (!events.length) return fail(res, 400, 'Cadastre os eventos desse mês antes de sugerir a escala.');
    const people = peopleOf(departmentId);
    const roles = rolesOf(departmentId);
    const reservedEvents = db.events.filter(event => event.departmentId === departmentId && eventMonth(event) !== month);
    const suggestions = suggestAssignments({ events, people, roles, availability: blocksFor(departmentId), reservedEvents });
    let assigned = 0;
    for (const suggested of suggestions) {
      db.events.find(event => event.id === suggested.id).assignments = suggested.assignments;
      assigned += roles.filter(role => suggested.assignments[role]).length;
    }
    const open = suggestions.reduce((total, event) => total + roles.filter(role => !event.assignments[role]).length, 0);
    const scale = getScale(departmentId, month);
    scale.status = 'draft';
    scale.publishedAt = null;
    scale.updatedAt = new Date().toISOString();
    await persist();
    return sendJson(res, 200, { events, assigned, open });
  }

  const publishRoute = route.match(/^\/api\/scales\/(\d{4}-\d{2})\/([a-zA-Z0-9-]+)\/publish$/);
  if (publishRoute && method === 'POST') {
    if (!manager) return fail(res, 403, 'Só líder, administrador ou TI pode confirmar a escala.');
    const [, month, departmentId] = publishRoute;
    if (!canManageDepartment(user, departmentId)) return fail(res, 403, 'Você não administra essa organização.');
    const roles = rolesOf(departmentId);
    const events = db.events.filter(event => event.departmentId === departmentId && eventMonth(event) === month);
    if (!events.length) return fail(res, 400, 'Esse mês não tem eventos cadastrados.');
    const unavailableCount = events.reduce((total, event) => total + roles.filter(role => event.assignments?.[role] && unavailable(event.assignments[role], event.date)).length, 0);
    const missing = events.reduce((total, event) => total + roles.filter(role => !event.assignments?.[role]).length, 0);
    if (missing) return fail(res, 409, `Ainda faltam ${missing} ${missing === 1 ? 'função' : 'funções'} para preencher.`);
    if (unavailableCount) return fail(res, 409, `${unavailableCount} pessoa${unavailableCount === 1 ? ' avisou' : 's avisaram'} que não pode${unavailableCount === 1 ? '' : 'm'} servir nessa data. Ajuste a escala antes de publicar.`);
    const scale = getScale(departmentId, month);
    scale.status = 'published';
    scale.publishedAt = new Date().toISOString();
    scale.updatedAt = scale.publishedAt;
    scale.confirmedById = user.id;
    await persist();
    await notify(publishedMessages(departmentId, month, events));
    return sendJson(res, 200, scale);
  }

  const responsibleRoute = route.match(/^\/api\/scales\/(\d{4}-\d{2})\/([a-zA-Z0-9-]+)\/responsible$/);
  if (responsibleRoute && method === 'PUT') {
    if (!manager) return fail(res, 403, 'Só líder, administrador ou TI pode indicar o responsável.');
    const [, month, departmentId] = responsibleRoute;
    if (!monthIsValid(month) || !canManageDepartment(user, departmentId) || !findDepartment(departmentId)) return fail(res, 400, 'Mês ou organização inválida.');
    const body = await readBody(req);
    const responsible = db.users.find(person => person.id === body.userId && isActive(person) && canManageDepartment(person, departmentId));
    if (!responsible) return fail(res, 400, 'Escolha um líder, administrador ou TI responsável.');
    const scale = getScale(departmentId, month);
    scale.responsibleUserId = responsible.id;
    scale.updatedAt = new Date().toISOString();
    await persist();
    return sendJson(res, 200, scale);
  }

  if (route === '/api/swaps/options' && method === 'GET') {
    const event = db.events.find(item => item.id === url.searchParams.get('event'));
    const role = String(url.searchParams.get('role') || '');
    const manages = event && canManageDepartment(user, event.departmentId);
    if (!event || !event.assignments?.[role] || !(manages || (event.assignments[role] === user.id && isPublished(event)))) return fail(res, 404, 'Escala não encontrada.');
    const options = swapOptions(event, role);
    // O motivo pode citar outra organização ou a indisponibilidade de alguém: só a liderança vê.
    return sendJson(res, 200, manages ? options : options.filter(item => !item.conflict));
  }

  if (route === '/api/swaps' && method === 'POST') {
    const body = await readBody(req);
    const role = String(body.role || '');
    const event = db.events.find(item => item.id === String(body.eventId || ''));
    if (!event || !isPublished(event) || event.date < saoPauloDate() || event.assignments?.[role] !== user.id) return fail(res, 404, 'Você não está nessa escala.');
    if (!swapOpen(event)) return fail(res, 400, `A troca precisa ser pedida pelo menos ${SWAP_MIN_DAYS} dias antes. Fale direto com a liderança.`);
    if (openSwaps().some(swap => swap.eventId === event.id && swap.role === role)) return fail(res, 409, 'Você já pediu para trocar esse dia.');
    const targetEventId = String(body.targetEventId || '');
    const target = targetEventId && swapOptions(event, role).find(item => item.eventId === targetEventId);
    if (targetEventId && (!target || target.conflict)) return fail(res, 409, 'Esse dia dá conflito com outra escala. Escolha outro dia.');
    const swap = { id: randomId('s'), eventId: event.id, role, userId: user.id, targetEventId, note: String(body.note || '').trim().slice(0, 180), createdAt: new Date().toISOString() };
    db.swaps = [...openSwaps(), swap];
    await persist();
    await notify(managersToNotify(event.departmentId).filter(person => person.id !== user.id).map(person => ({ person, title: 'Pedido de troca', body: `${user.name} quer trocar o dia ${shortDate(event.date)}${target ? ` por ${shortDate(target.date)}` : ''} em ${findDepartment(event.departmentId).name}. Confira em Avisos e trocas.` })));
    return sendJson(res, 201, swap);
  }

  const swapRoute = route.match(/^\/api\/swaps\/([a-zA-Z0-9-]+)$/);
  if (swapRoute && ['PUT', 'DELETE'].includes(method)) {
    const swap = openSwaps().find(item => item.id === swapRoute[1]);
    const event = swap && db.events.find(item => item.id === swap.eventId);
    const manages = event && canManageDepartment(user, event.departmentId);
    if (!event || !(manages || (method === 'DELETE' && swap.userId === user.id))) return fail(res, 404, 'Esse pedido de troca não existe mais.');
    const person = db.users.find(item => item.id === swap.userId);
    const messages = [];
    if (method === 'PUT') {
      const body = await readBody(req);
      const option = swapOptions(event, swap.role).find(item => item.eventId === String(body.targetEventId || ''));
      if (!option) return fail(res, 409, 'Esse dia não está mais disponível para troca. Escolha outro dia.');
      if (option.conflict) return fail(res, 409, `Conflito: ${option.conflict} Escolha outro dia.`);
      const target = db.events.find(item => item.id === option.eventId);
      const other = db.users.find(item => item.id === target.assignments?.[swap.role]);
      target.assignments = { ...target.assignments, [swap.role]: person.id };
      event.assignments[swap.role] = other?.id || '';
      const place = findDepartment(event.departmentId).name;
      messages.push({ person, title: 'Troca confirmada', body: `Em ${place}, você saiu do dia ${shortDate(event.date)} e agora serve em ${shortDate(target.date)}, às ${target.time}.` });
      if (other) messages.push({ person: other, title: 'Sua escala mudou', body: `Em ${place}, você trocou com ${person.name}: saiu do dia ${shortDate(target.date)} e agora serve em ${shortDate(event.date)}, às ${event.time}.` });
    } else if (swap.userId !== user.id) messages.push({ person, title: 'Troca não aprovada', body: `Você continua na escala do dia ${shortDate(event.date)}. Fale com a liderança se não puder servir.` });
    db.swaps = db.swaps.filter(item => item.id !== swap.id);
    await persist();
    await notify(messages.filter(message => message.person.id !== user.id));
    return sendJson(res, 200, { ok: true });
  }

  if (route === '/api/availability' && method === 'POST') {
    const body = await readBody(req);
    const targetUserId = body.userId ? String(body.userId) : user.id;
    const target = db.users.find(person => person.id === targetUserId);
    const date = String(body.date || '');
    if (!target || !isActive(target) || (target.id !== user.id && !canManagePerson(user, target))) return fail(res, 403, 'Você não pode registrar aviso para essa pessoa.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < saoPauloDate()) return fail(res, 400, 'Informe uma data de hoje em diante.');
    if (db.availability.some(item => item.userId === target.id && item.date === date)) return fail(res, 409, 'Já existe um aviso para essa pessoa nessa data.');
    const item = { id: randomId('a'), userId: target.id, date, note: String(body.note || '').trim().slice(0, 180), status: 'pending', createdAt: new Date().toISOString() };
    db.availability.push(item);
    await persist();
    const managers = new Set(membershipsOf(target).flatMap(entry => managersToNotify(entry.departmentId)).filter(person => person.id !== user.id));
    await notify([...managers].map(person => ({ person, title: 'Aviso de indisponibilidade', body: `${target.name} não pode servir em ${shortDate(date)}.` })));
    return sendJson(res, 201, item);
  }

  const availabilityRoute = route.match(/^\/api\/availability\/([a-zA-Z0-9-]+)$/);
  if (availabilityRoute && method === 'PATCH') {
    if (!manager) return fail(res, 403, 'Só líder, administrador ou TI pode resolver avisos.');
    const item = db.availability.find(entry => entry.id === availabilityRoute[1]);
    const owner = db.users.find(person => person.id === item?.userId);
    if (!owner || !canManagePerson(user, owner)) return fail(res, 404, 'Aviso não encontrado.');
    item.status = 'resolved';
    item.resolvedById = user.id;
    item.resolvedAt = new Date().toISOString();
    await persist();
    return sendJson(res, 200, item);
  }

  if (availabilityRoute && method === 'DELETE') {
    const item = db.availability.find(entry => entry.id === availabilityRoute[1]);
    const owner = db.users.find(person => person.id === item?.userId);
    if (!owner || (owner.id !== user.id && !canManagePerson(user, owner))) return fail(res, 404, 'Aviso não encontrado.');
    db.availability = db.availability.filter(entry => entry !== item);
    await persist();
    return sendJson(res, 200, { ok: true });
  }

  return fail(res, 404, 'Rota não encontrada.');
}

function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!STATIC_FILES.has(relative)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  const file = path.join(__dirname, relative);
  fs.readFile(file, (error, content) => {
    if (error) { res.writeHead(500); return res.end('Não foi possível abrir o app.'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(content);
  });
}

// O estado fica em memória durante a requisição: atender uma por vez evita que uma sobrescreva a outra.
// Se outra instância gravar antes, a operação é refeita sobre os dados novos.
function runExclusive(task) {
  const result = requestQueue.then(async () => {
    for (let attempt = 1; ; attempt++) {
      try { return await task(); }
      catch (error) { if (error.code !== 'VERSION_CONFLICT' || attempt >= 5) throw error; }
    }
  });
  requestQueue = result.catch(() => {});
  return result;
}

async function handler(req, res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    try {
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        const parsed = await readBody(req);
        req.body = parsed && typeof parsed === 'object' ? parsed : {};
      }
      await runExclusive(() => handleApi(req, res, url));
    }
    catch (error) {
      if (!res.headersSent) fail(res, error.status || 500, error.status ? error.message : 'O servidor encontrou um erro.');
      else res.destroy();
      if (!error.status) console.error(error);
    }
    return;
  }
  if (req.method === 'GET') return serveStatic(req, res, url.pathname);
  res.writeHead(405); res.end();
}

if (require.main === module) {
  refreshDatabase().then(() => {
    http.createServer(handler).listen(PORT, HOST, () => {
      console.log(`Escala rodando em http://${HOST}:${PORT}`);
    });
  }).catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { handler, reminderMessages };
