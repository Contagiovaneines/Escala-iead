const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { suggestAssignments, nextCandidate } = require('./scheduler');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4173);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'store.json');
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const SCHEMA_VERSION = 5;
// A versão anterior do app refaz as escalas se não achar este número; mantê-lo permite voltar atrás ou usar as duas no mesmo banco.
const LEGACY_DEMO_VERSION = 4;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_FUNCTIONS = [
  { id: 'photo', name: 'Fotos', color: '#ba82df', exclusive: true },
  { id: 'live', name: 'Live', color: '#4da889', exclusive: false },
  { id: 'projector', name: 'Projetor', color: '#e0a644', exclusive: false },
];
const FUNCTION_COLORS = ['#ba82df', '#4da889', '#e0a644', '#4f7be8', '#d9707f', '#3aa6b9', '#8a9a3b', '#c2703d', '#7a6bd6', '#5f7186'];
const ACCESS_RANK = { member: 0, leader: 1, admin: 2, ti: 3 };
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8' };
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

function publicUser(user, includePrivate = false) {
  const result = { id: user.id, name: user.name, departmentId: user.departmentId, skills: user.skills, role: user.role, active: user.active !== false };
  if (includePrivate) Object.assign(result, { phone: user.phone, username: user.username || '', hasLogin: Boolean(user.passwordHash) });
  return result;
}

function isActive(user) { return user.active !== false; }
function isManager(user) { return ['ti', 'admin', 'leader'].includes(user.role); }
function canInvite(user) { return ['ti', 'admin'].includes(user.role); }
function canManageDepartment(user, departmentId) { return isManager(user) && (user.role === 'ti' || user.departmentId === departmentId); }
function assignableRoles(user) { return user.role === 'ti' ? ['member', 'leader', 'admin', 'ti'] : user.role === 'admin' ? ['member', 'leader'] : []; }
// 'full' edita o cadastro inteiro; 'skills' só as funções que a pessoa exerce.
function editLevel(actor, target) {
  if (actor.role === 'ti') return 'full';
  if (!isManager(actor) || actor.departmentId !== target.departmentId) return null;
  if (actor.id === target.id) return 'skills';
  if (actor.role === 'admin' && ACCESS_RANK[target.role] < ACCESS_RANK.admin) return 'full';
  return actor.role === 'leader' && target.role === 'member' ? 'skills' : null;
}
function findDepartment(id) { return db.departments.find(dept => dept.id === id); }
function rolesOf(departmentId) { return (findDepartment(departmentId)?.functions || []).map(item => item.id); }
function peopleOf(departmentId) { return db.users.filter(person => person.departmentId === departmentId && isActive(person)); }
function scaleKey(departmentId, month) { return `${departmentId}|${month}`; }
function defaultResponsible(departmentId) {
  const managers = db.users.filter(person => isActive(person) && isManager(person));
  return (managers.find(person => person.departmentId === departmentId && person.role !== 'ti') || managers.find(person => person.role === 'ti'))?.id || null;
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
function unavailable(userId, date) { return db.availability.some(item => item.userId === userId && item.date === date); }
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
      if (isActive(person) && person.departmentId === event.departmentId && person.skills.includes(role)) continue;
      event.assignments[role] = '';
      markDraft(event.departmentId, eventMonth(event));
      released++;
    }
  }
  return released;
}

function badRequest(message, status = 400) { return Object.assign(new Error(message), { status }); }

function readName(body) {
  const name = String(body.name || '').trim();
  if (name.length < 2 || name.length > 80) throw badRequest('Informe o nome completo.');
  return name;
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
function readPassword(value) {
  const password = String(value || '');
  if (password.length < 6 || password.length > 100) throw badRequest('A senha deve ter pelo menos 6 caracteres.');
  return password;
}
function readSkills(value, departmentId, required = false) {
  const skills = Array.isArray(value) ? [...new Set(value.map(String))] : [];
  const functions = findDepartment(departmentId)?.functions || [];
  if (skills.some(skill => !functions.some(item => item.id === skill))) throw badRequest('Escolha funções válidas desta organização.');
  if (required && !skills.length) throw badRequest('Escolha ao menos uma função.');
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

function inviteProblem(invite) {
  if (!invite) return 'Este convite não existe ou foi cancelado. Peça um novo link.';
  if (Date.parse(invite.expiresAt) < Date.now()) return 'Este convite venceu. Peça um novo link.';
  if (invite.maxUses && invite.uses >= invite.maxUses) return 'Este convite já foi usado. Peça um novo link.';
  if (!findDepartment(invite.departmentId)) return 'A organização deste convite não existe mais.';
  return null;
}
function canSeeInvite(user, invite) {
  return canInvite(user) && canManageDepartment(user, invite.departmentId) && assignableRoles(user).includes(invite.role);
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
  const manager = isManager(user);
  const inScope = departmentId => user.role === 'ti' || departmentId === user.departmentId;
  const isPublished = (departmentId, month) => db.scales[scaleKey(departmentId, month)]?.status === 'published';
  const visibleUsers = db.users.filter(person => inScope(person.departmentId) || (manager && person.role === 'ti'));
  return {
    user: { ...publicUser(user, true) },
    departments: db.departments.filter(dept => inScope(dept.id)),
    users: visibleUsers.map(person => ({ ...publicUser(person, manager && inScope(person.departmentId)), ...(manager ? { editLevel: editLevel(user, person) } : {}) })),
    events: db.events.filter(event => inScope(event.departmentId) && (manager || isPublished(event.departmentId, eventMonth(event)))),
    scales: Object.values(db.scales).filter(scale => inScope(scale.departmentId) && (manager || scale.status === 'published')),
    availability: db.availability.flatMap(item => {
      const person = db.users.find(entry => entry.id === item.userId);
      if (!person || !(item.userId === user.id || (manager && inScope(person.departmentId)))) return [];
      return [{ ...item, user: publicUser(person) }];
    }),
    invites: db.invites.filter(invite => canSeeInvite(user, invite) && !inviteProblem(invite)),
    isManager: manager,
    canInvite: canInvite(user),
    canManageOrganizations: user.role === 'ti',
    assignableRoles: assignableRoles(user),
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

function randomId(prefix) { return `${prefix}-${crypto.randomBytes(7).toString('hex')}`; }

async function handleApi(req, res, url) {
  if (process.env.VERCEL && (!process.env.DATABASE_URL || !SESSION_SECRET)) return fail(res, 503, 'Configure DATABASE_URL e SESSION_SECRET nas variáveis do projeto Vercel.');
  await refreshDatabase();
  const method = req.method;
  const route = url.pathname;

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
      id: randomId('u'), name: readName(body), phone: readPhone(body, true), username: readUsername(body), departmentId: invite.departmentId,
      skills: readSkills(body.skills, invite.departmentId, invite.role === 'member'), role: invite.role, active: true, createdAt: new Date().toISOString(),
    };
    setPassword(person, readPassword(body.password));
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
    return sendJson(res, 200, scopedBootstrap(user));
  }
  if (!user) return fail(res, 401, 'Entre na sua conta.');

  const manager = isManager(user);

  if (route === '/api/account' && method === 'PUT') {
    const body = await readBody(req);
    user.name = readName(body);
    user.phone = readPhone(body, false);
    const username = body.username === undefined ? user.username : readUsername(body, user.id);
    if (body.newPassword || username !== user.username) {
      if (!passwordMatches(user, String(body.currentPassword || ''))) return fail(res, 403, 'Para mudar o login ou a senha, informe a senha atual correta.');
      user.username = username;
      if (body.newPassword) setPassword(user, readPassword(body.newPassword));
    }
    await persist();
    setSession(res, user);
    return sendJson(res, 200, { user: publicUser(user, true) });
  }

  if (route === '/api/users' && method === 'POST') {
    if (!canInvite(user)) return fail(res, 403, 'Só administrador ou TI pode acrescentar pessoas.');
    const body = await readBody(req);
    const departmentId = String(body.departmentId || user.departmentId);
    if (!findDepartment(departmentId) || !canManageDepartment(user, departmentId)) return fail(res, 403, 'Você não administra essa organização.');
    const role = String(body.role || 'member');
    if (!assignableRoles(user).includes(role)) return fail(res, 403, 'Você não pode criar esse nível de acesso.');
    const person = { id: randomId('u'), name: readName(body), phone: readPhone(body, false), username: '', departmentId, skills: readSkills(body.skills, departmentId), role, active: true, createdAt: new Date().toISOString() };
    if (body.username || body.password) {
      person.username = readUsername(body);
      setPassword(person, readPassword(body.password));
    } else if (role !== 'member') return fail(res, 400, 'Defina login e senha para quem vai administrar a escala.');
    db.users.push(person);
    await persist();
    return sendJson(res, 201, publicUser(person, true));
  }

  const userRoute = route.match(/^\/api\/users\/([a-zA-Z0-9-]+)(\/active)?$/);
  if (userRoute && method === 'PUT') {
    const target = db.users.find(person => person.id === userRoute[1]);
    if (!target) return fail(res, 404, 'Pessoa não encontrada.');
    const level = editLevel(user, target);
    if (!level) return fail(res, 403, 'Você não pode alterar essa pessoa.');
    const body = await readBody(req);
    if (userRoute[2]) {
      if (level !== 'full') return fail(res, 403, 'Só administrador ou TI pode remover pessoas.');
      if (target.id === user.id) return fail(res, 409, 'Você não pode remover a própria conta.');
      target.active = Boolean(body.active);
      target.sessionVersion = (target.sessionVersion || 0) + 1;
    } else if (level === 'skills') {
      target.skills = readSkills(body.skills, target.departmentId);
    } else {
      const departmentId = String(body.departmentId || target.departmentId);
      if (!findDepartment(departmentId) || !canManageDepartment(user, departmentId)) return fail(res, 403, 'Você não administra essa organização.');
      const role = String(body.role || target.role);
      if (target.id === user.id && role !== user.role) return fail(res, 409, 'Você não pode mudar o próprio nível de acesso.');
      if (!assignableRoles(user).includes(role)) return fail(res, 403, 'Você não pode definir esse nível de acesso.');
      target.name = readName(body);
      target.phone = readPhone(body, false);
      target.skills = readSkills(body.skills, departmentId);
      target.departmentId = departmentId;
      if (body.username || target.username || body.password) target.username = readUsername(body, target.id);
      if (body.password) setPassword(target, readPassword(body.password));
      if (target.username && !target.passwordHash) return fail(res, 400, 'Defina também uma senha para esse login.');
      if (role !== 'member' && !target.passwordHash) return fail(res, 400, 'Defina login e senha para quem vai administrar a escala.');
      target.role = role;
    }
    const released = releaseInvalidAssignments(target);
    await persist();
    if (target.id === user.id) setSession(res, target);
    return sendJson(res, 200, { user: publicUser(target, true), released });
  }

  if (route === '/api/invites' && method === 'POST') {
    if (!canInvite(user)) return fail(res, 403, 'Só administrador ou TI pode convidar pessoas.');
    const body = await readBody(req);
    const departmentId = String(body.departmentId || user.departmentId);
    if (!findDepartment(departmentId) || !canManageDepartment(user, departmentId)) return fail(res, 403, 'Você não administra essa organização.');
    const role = String(body.role || 'member');
    if (role === 'ti' || !assignableRoles(user).includes(role)) return fail(res, 403, 'Você não pode convidar para esse nível de acesso.');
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
      if (!canInvite(user) || !canManageDepartment(user, department.id)) return fail(res, 403, 'Só administrador ou TI pode alterar a organização.');
    } else if (user.role !== 'ti') return fail(res, 403, 'Só TI pode criar ou excluir organizações.');

    if (method === 'DELETE' && department) {
      if (db.users.some(person => person.departmentId === department.id) || db.events.some(event => event.departmentId === department.id)) return fail(res, 409, 'Essa organização tem pessoas ou eventos. Mova as pessoas e exclua os eventos antes.');
      db.departments = db.departments.filter(entry => entry !== department);
      db.invites = db.invites.filter(invite => invite.departmentId !== department.id);
      for (const [key, scale] of Object.entries(db.scales)) if (scale.departmentId === department.id) delete db.scales[key];
      await persist();
      return sendJson(res, 200, { ok: true });
    }

    if ((method === 'POST') === Boolean(department)) return fail(res, 405, 'Método não permitido.');
    const body = await readBody(req);
    const name = String(body.name || '').trim();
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
    for (const person of db.users.filter(entry => entry.departmentId === department.id)) {
      person.skills = person.skills.filter(skill => functions.some(item => item.id === skill));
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
      if (personId && (assignedElsewhere(personId, event, role) || unavailable(personId, event.date))) event.assignments[role] = '';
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
      if (!person || !isActive(person) || person.departmentId !== event.departmentId || !person.skills.includes(role)) return fail(res, 400, 'Essa pessoa não está habilitada para essa função nesta organização.');
      if (assignedElsewhere(person.id, event, role)) return fail(res, 409, 'Essa pessoa já está em outra função na mesma data.');
      if (unavailable(person.id, event.date)) return fail(res, 409, 'Essa pessoa avisou que não pode servir nessa data.');
      replacement = personId;
    } else replacement = nextCandidate({ event, role, people: peopleOf(event.departmentId), roles: rolesOf(event.departmentId), events: db.events, availability: db.availability, excludeUserId: previousPersonId });
    event.assignments = event.assignments || {};
    event.assignments[role] = replacement;
    const month = eventMonth(event);
    const deptPeople = peopleOf(event.departmentId);
    const reservedEvents = db.events.filter(item => item.departmentId === event.departmentId && eventMonth(item) === month && item.date <= event.date);
    const futureEvents = db.events.filter(item => item.departmentId === event.departmentId && eventMonth(item) === month && item.date > event.date);
    const rebalance = suggestAssignments({ events: futureEvents, people: deptPeople, roles: rolesOf(event.departmentId), availability: db.availability, reservedEvents });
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
    const suggestions = suggestAssignments({ events, people, roles, availability: db.availability, reservedEvents });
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

  if (route === '/api/availability' && method === 'POST') {
    const body = await readBody(req);
    const targetUserId = manager && body.userId ? String(body.userId) : user.id;
    const target = db.users.find(person => person.id === targetUserId);
    const date = String(body.date || '');
    if (!target || !isActive(target) || (target.id !== user.id && !canManageDepartment(user, target.departmentId))) return fail(res, 403, 'Você não pode registrar aviso para essa pessoa.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < saoPauloDate()) return fail(res, 400, 'Informe uma data de hoje em diante.');
    if (db.availability.some(item => item.userId === target.id && item.date === date)) return fail(res, 409, 'Já existe um aviso para essa pessoa nessa data.');
    const item = { id: randomId('a'), userId: target.id, date, note: String(body.note || '').trim().slice(0, 180), status: 'pending', createdAt: new Date().toISOString() };
    db.availability.push(item);
    await persist();
    return sendJson(res, 201, item);
  }

  const availabilityRoute = route.match(/^\/api\/availability\/([a-zA-Z0-9-]+)$/);
  if (availabilityRoute && method === 'PATCH') {
    if (!manager) return fail(res, 403, 'Só líder, administrador ou TI pode resolver avisos.');
    const item = db.availability.find(entry => entry.id === availabilityRoute[1]);
    const owner = db.users.find(person => person.id === item?.userId);
    if (!owner || !canManageDepartment(user, owner.departmentId)) return fail(res, 404, 'Aviso não encontrado.');
    item.status = 'resolved';
    item.resolvedById = user.id;
    item.resolvedAt = new Date().toISOString();
    await persist();
    return sendJson(res, 200, item);
  }

  if (availabilityRoute && method === 'DELETE') {
    const item = db.availability.find(entry => entry.id === availabilityRoute[1]);
    const owner = db.users.find(person => person.id === item?.userId);
    if (!owner || (owner.id !== user.id && !canManageDepartment(user, owner.departmentId))) return fail(res, 404, 'Aviso não encontrado.');
    db.availability = db.availability.filter(entry => entry !== item);
    await persist();
    return sendJson(res, 200, { ok: true });
  }

  return fail(res, 404, 'Rota não encontrada.');
}

function serveStatic(req, res, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!['index.html', 'styles.css', 'app.js'].includes(relative)) {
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
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    try {
      if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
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

module.exports = { handler };
