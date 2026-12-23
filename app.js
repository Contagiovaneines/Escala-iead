const appState = { data: null, view: 'schedule', month: localDate().slice(0, 7), departmentId: '', editingEventId: null, toastTimer: null, calendarMode: 'calendar', calendarDate: null, pendingConflict: null, conflictTimer: null, conflictTarget: null, editingPersonId: null, editingOrganizationId: null, invite: null };
const SERVICE_VERSES = [
  { text: 'Sirvam uns aos outros, cada um conforme o dom que recebeu.', reference: '1 Pedro 4:10' },
  { text: 'Tudo o que fizerem, façam de todo o coração.', reference: 'Colossenses 3:23' },
  { text: 'Sirvam ao Senhor com alegria.', reference: 'Salmos 100:2' },
  { text: 'Sejam sempre abundantes na obra do Senhor.', reference: '1 Coríntios 15:58' },
];

function updateServiceVerse() {
  const quote = document.getElementById('service-verse');
  const reference = document.getElementById('verse-reference');
  if (!quote || !reference) return;
  const verse = SERVICE_VERSES[Math.floor(Date.now() / 3600000) % SERVICE_VERSES.length];
  quote.textContent = `“${verse.text}”`;
  reference.textContent = verse.reference;
}

function scheduleVerseUpdate() {
  setTimeout(() => { updateServiceVerse(); scheduleVerseUpdate(); }, 3600000 - (Date.now() % 3600000) + 50);
}

function esc(value = '') { return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]); }
function initials(name = '') { return name.trim().split(/\s+/).slice(0, 2).map(word => word[0]?.toUpperCase() || '').join(''); }
function localDate(date = new Date()) { return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10); }
function parseDate(value) { return new Date(`${value}T12:00:00`); }
function formatDate(value, options) { return new Intl.DateTimeFormat('pt-BR', options).format(parseDate(value)); }
function functionsOf(departmentId) { return appState.data?.departments.find(department => department.id === departmentId)?.functions || []; }
function rolesOf(departmentId) { return functionsOf(departmentId).map(item => item.id); }
function fullRoleName(role, departmentId) { return functionsOf(departmentId).find(item => item.id === role)?.name || 'Função removida'; }
function roleDot(role, departmentId) { return dot(functionsOf(departmentId).find(item => item.id === role)?.color); }
function icon(name) { return `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`; }
function dot(color) { return `<i class="role-dot" style="background:${esc(color || '#9aa4b2')}"></i>`; }
function isManager(departmentId = appState.departmentId) { return ['leader', 'admin', 'ti'].includes(appState.data?.access[departmentId]); }
function isAdmin(departmentId = appState.departmentId) { return ['admin', 'ti'].includes(appState.data?.access[departmentId]); }
function avatar(person, className = 'person-avatar') {
  return `<span class="${className}">${person.photo ? `<img src="/api/users/${esc(person.id)}/photo?v=${esc(person.photo)}" alt="" loading="lazy" />` : esc(initials(person.name))}</span>`;
}
function currentUser() { return appState.data?.user; }
function departmentName(id) { return appState.data?.departments.find(department => department.id === id)?.name || 'Organização'; }
function monthLabel(value) { const [year, month] = value.split('-').map(Number); return new Intl.DateTimeFormat('pt-BR', { month: 'long', year: 'numeric' }).format(new Date(year, month - 1, 1)); }

async function api(route, options = {}) {
  const response = await fetch(route, {
    method: options.method || 'GET',
    credentials: 'same-origin',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const payload = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && route !== '/api/login' && route !== '/api/signup') showAuth('login');
    const error = new Error(payload.error || 'Não foi possível concluir essa ação.');
    error.status = response.status;
    throw error;
  }
  return payload;
}

function toast(message) {
  const node = document.getElementById('toast');
  node.textContent = message;
  // Popover fica acima dos diálogos abertos; reabrir o traz para a frente.
  if (node.showPopover) { if (node.matches(':popover-open')) node.hidePopover(); node.showPopover(); }
  node.classList.add('visible');
  clearTimeout(appState.toastTimer);
  appState.toastTimer = setTimeout(() => { node.classList.remove('visible'); if (node.hidePopover) node.hidePopover(); }, 5000);
}

function showConflictModal() {
  const conflict = appState.pendingConflict;
  if (!conflict) return;
  const dialog = document.getElementById('conflict-dialog');
  const person = conflict.personName || lookupPerson(conflict.personId)?.name || 'Essa pessoa';
  const targetEvent = appState.data.events.find(event => event.id === conflict.eventId);
  const otherEvent = appState.data.events.find(event => event.id === conflict.otherEventId);
  const targetName = targetEvent?.name || conflict.eventName || 'este evento';
  if (conflict.kind === 'availability') {
    document.getElementById('conflict-message').textContent = `${person} avisou que não pode servir em ${formatDate(conflict.date, { day: 'numeric', month: 'long' })}. Escolha outra pessoa para ${fullRoleName(conflict.role, conflict.departmentId)} em ${targetName}.`;
  } else if (conflict.otherRole) {
    const otherName = otherEvent?.name || conflict.otherEventName || targetName;
    document.getElementById('conflict-message').textContent = `${person} já está em ${fullRoleName(conflict.otherRole, conflict.departmentId)} no evento “${otherName}”. A escala bloqueia uma segunda função em ${formatDate(conflict.date, { day: 'numeric', month: 'long' })}.`;
  } else {
    document.getElementById('conflict-message').textContent = conflict.message || 'Há um conflito de função nesta data. Ajuste a escala para continuar.';
  }
  document.getElementById('conflict-detail').textContent = `Vaga a revisar: ${fullRoleName(conflict.role, conflict.departmentId)} · ${targetName} · ${formatDate(conflict.date, { weekday: 'long', day: 'numeric', month: 'long' })}.`;
  if (!dialog.open) dialog.showModal();
}

function scheduleConflictReminder(delay = 60000) {
  clearTimeout(appState.conflictTimer);
  if (!appState.pendingConflict) return;
  appState.conflictTimer = setTimeout(() => {
    if (!appState.pendingConflict) return;
    if (document.hidden) { scheduleConflictReminder(60000); return; }
    api('/api/me').then(data => {
      if (!appState.pendingConflict) return;
      appState.data = data;
      render();
      syncConflictState();
      if (appState.pendingConflict) {
        showConflictModal();
        scheduleConflictReminder(60000);
      }
    }).catch(() => {
      if (!appState.pendingConflict) return;
      showConflictModal();
      scheduleConflictReminder(60000);
    });
  }, delay);
}

function clearConflict(showMessage = false) {
  if (!appState.pendingConflict) return;
  clearTimeout(appState.conflictTimer);
  appState.conflictTimer = null;
  appState.pendingConflict = null;
  appState.conflictTarget = null;
  localStorage.removeItem(`escala-conflict-${currentUser()?.id || 'guest'}`);
  const dialog = document.getElementById('conflict-dialog');
  if (dialog.open) dialog.close();
  if (showMessage) toast('Conflito resolvido. O alerta foi desativado.');
  if (appState.data) renderSchedule();
}

function findPersistedConflict() {
  const seen = new Map();
  for (const event of appState.data.events.filter(item => isManager(item.departmentId))) for (const role of rolesOf(event.departmentId)) {
    const personId = event.assignments?.[role];
    if (!personId) continue;
    const key = `${event.departmentId}|${event.date}|${personId}`;
    const previous = seen.get(key);
    if (previous) return {
      source: 'actual', personId, personName: lookupPerson(personId)?.name, date: event.date,
      departmentId: event.departmentId, eventId: event.id, eventName: event.name, role,
      otherEventId: previous.eventId, otherEventName: previous.eventName, otherRole: previous.role,
      initialTargetPersonId: personId, initialOtherPersonId: personId,
    };
    seen.set(key, { eventId: event.id, eventName: event.name, role });
  }
  return null;
}

function beginConflict(conflict) {
  const user = currentUser();
  if (!user) return;
  appState.pendingConflict = { ...conflict, userId: user.id, createdAt: Date.now() };
  localStorage.setItem(`escala-conflict-${user.id}`, JSON.stringify(appState.pendingConflict));
  showConflictModal();
  scheduleConflictReminder(60000);
}

function beginBlockedConflict(event, role, personId, message, source = 'blocked') {
  if (!event || !personId) return;
  const other = appState.data.events.flatMap(candidate => rolesOf(candidate.departmentId).map(otherRole => ({ candidate, otherRole }))).find(({ candidate, otherRole }) => candidate.departmentId === event.departmentId && candidate.date === event.date && !(candidate.id === event.id && otherRole === role) && candidate.assignments?.[otherRole] === personId);
  const person = lookupPerson(personId);
  beginConflict({
    source,
    kind: message.toLocaleLowerCase('pt-BR').includes('avisou que não pode') ? 'availability' : 'assignment',
    personId,
    personName: person?.name || 'Essa pessoa',
    date: event.date,
    departmentId: event.departmentId,
    eventId: event.id,
    eventName: event.name,
    role,
    otherEventId: other?.candidate.id || '',
    otherEventName: other?.candidate.name || '',
    otherRole: other?.otherRole || '',
    initialTargetPersonId: event.assignments?.[role] || '',
    initialOtherPersonId: other?.candidate.assignments?.[other.otherRole] || '',
    message,
  });
}

function restoreConflict() {
  const user = currentUser();
  if (!user) return;
  if (appState.pendingConflict?.userId === user.id) return;
  appState.pendingConflict = null;
  try {
    const stored = JSON.parse(localStorage.getItem(`escala-conflict-${user.id}`) || 'null');
    if (stored?.userId === user.id) appState.pendingConflict = stored;
  } catch { localStorage.removeItem(`escala-conflict-${user.id}`); }
}

function syncConflictState() {
  restoreConflict();
  const actual = appState.data.isManager ? findPersistedConflict() : null;
  let pending = appState.pendingConflict;
  if (actual && !pending) {
    beginConflict(actual);
    return;
  }
  if (!pending) return;
  if (pending.userId !== currentUser()?.id) { clearConflict(); return; }
  if (pending.source === 'actual') {
    const stillPresent = actual && actual.personId === pending.personId && actual.date === pending.date && actual.eventId === pending.eventId && actual.role === pending.role;
    if (!stillPresent) { clearConflict(true); return; }
  } else {
    const target = appState.data.events.find(event => event.id === pending.eventId);
    const other = appState.data.events.find(event => event.id === pending.otherEventId);
    const targetValue = target?.assignments?.[pending.role] || '';
    const otherValue = other?.assignments?.[pending.otherRole] || '';
    const targetChanged = target && targetValue !== (pending.initialTargetPersonId || '');
    const otherChanged = other && pending.otherRole && otherValue !== (pending.initialOtherPersonId || '');
    if (targetChanged || otherChanged) { clearConflict(true); return; }
  }
  if (!document.getElementById('conflict-dialog').open) scheduleConflictReminder(60000);
}

function closeConflictAndWait() {
  const dialog = document.getElementById('conflict-dialog');
  if (dialog.open) dialog.close();
  scheduleConflictReminder(60000);
}

function goToConflict() {
  const conflict = appState.pendingConflict;
  if (!conflict) return;
  appState.conflictTarget = { eventId: conflict.eventId, role: conflict.role };
  appState.month = conflict.date.slice(0, 7);
  appState.departmentId = conflict.departmentId;
  appState.calendarMode = isManager() ? 'list' : 'calendar';
  document.getElementById('conflict-dialog').close();
  switchView('schedule');
  requestAnimationFrame(() => {
    const target = [...document.querySelectorAll('[data-conflict-slot]')].find(element => element.dataset.conflictSlot === `${conflict.eventId}|${conflict.role}`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
  scheduleConflictReminder(60000);
}

function showAuth(panel = 'login') {
  document.getElementById('auth-screen').hidden = false;
  document.getElementById('app-shell').hidden = true;
  document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
  document.getElementById('login-panel').hidden = panel !== 'login';
  document.getElementById('signup-panel').hidden = panel !== 'signup';
  document.getElementById('login-password').value = '';
}

function skillPicker(departmentId, functions, selected = []) {
  return functions.map(item => `<label class="skill-option"><input type="checkbox" name="skills" value="${esc(item.id)}" ${item.exclusive ? 'data-exclusive' : ''} ${selected.includes(item.id) ? 'checked' : ''} /><span>${dot(item.color)}${esc(item.name)}</span></label>`).join('') || '<p class="field-hint">Esta organização ainda não tem funções.</p>';
}
function skillHelp(functions) {
  const names = functions.filter(item => item.exclusive).map(item => item.name);
  return `Pode marcar mais de uma. Sem marcar nenhuma, a pessoa pode ser escalada em qualquer função.${names.length ? ` ${names.join(', ')}: equipe separada, não combina com outras.` : ''}`;
}
function pickedSkills(container) { return [...container.querySelectorAll('input[name="skills"]:checked')].map(input => input.value); }
document.addEventListener('change', event => {
  const input = event.target;
  if (input.name !== 'skills' || !input.checked) return;
  input.closest('.skill-options').querySelectorAll('input[name="skills"]').forEach(other => {
    if (other !== input && ('exclusive' in input.dataset || 'exclusive' in other.dataset)) other.checked = false;
  });
});

function inviteTokenFromUrl() { return new URLSearchParams(location.hash.slice(1)).get('convite') || ''; }
function clearInviteFromUrl() { appState.invite = null; history.replaceState(null, '', location.pathname); }

async function openInvite(token) {
  try {
    const invite = await api(`/api/invites/${encodeURIComponent(token)}`);
    appState.invite = { ...invite, token };
    document.getElementById('invite-organization').textContent = invite.department.name;
    document.getElementById('invite-intro').textContent = `Você foi convidado para a organização ${invite.department.name}${invite.role === 'member' ? '' : ` como ${roleTitle(invite.role).toLowerCase()}`}.`;
    document.getElementById('signup-skills').innerHTML = skillPicker(invite.department.id, invite.department.functions);
    document.getElementById('signup-skill-help').textContent = skillHelp(invite.department.functions);
    showAuth('signup');
  } catch (error) {
    clearInviteFromUrl();
    await startSession();
    toast(error.message);
  }
}

async function loadApp() {
  const data = await api('/api/me');
  appState.data = data;
  appState.loadedAt = Date.now();
  document.getElementById('auth-screen').hidden = true;
  document.getElementById('app-shell').hidden = false;
  if (!data.departments.some(department => department.id === appState.departmentId)) appState.departmentId = data.user.departmentId;
  if (!data.isManager && !['schedule', 'availability'].includes(appState.view)) appState.view = 'schedule';
  if (!data.isManager && appState.view === 'organizations') appState.view = 'schedule';
  setConnected(true);
  render();
  syncConflictState();
}

function setConnected(connected) {
  document.getElementById('connection-label').textContent = connected ? 'Conectado' : 'Sem conexão';
  document.querySelector('.saved-state').classList.toggle('offline', !connected);
}

function rankTag(role) { return `<span class="rank-tag rank-${esc(role)}">${roleTitle(role)}</span>`; }
function skillTags(person) {
  return person.skills.map(skill => {
    const color = functionsOf(person.departmentId).find(item => item.id === skill)?.color || '#9aa4b2';
    return `<i class="mini-role skill-tag" style="--tag:${esc(color)}">${dot(color)}${esc(fullRoleName(skill, person.departmentId))}</i>`;
  }).join('') || '<i class="mini-role empty">Qualquer função</i>';
}
function roleTitle(role) { return ({ member: 'Membro', leader: 'Líder', admin: 'Administrador', ti: 'TI' })[role] || 'Membro'; }

function render() {
  if (!appState.data) return;
  const user = currentUser();
  const manager = isManager();
  const dept = departmentName(appState.departmentId);
  document.getElementById('workspace-name').textContent = dept;
  document.getElementById('breadcrumb-department').textContent = dept;
  document.getElementById('profile-name').textContent = user.name;
  document.getElementById('profile-role').textContent = roleTitle(appState.data.access[appState.departmentId]);
  document.querySelectorAll('.user-initials').forEach(element => { element.innerHTML = user.photo ? `<img src="/api/users/${esc(user.id)}/photo?v=${esc(user.photo)}" alt="" />` : esc(initials(user.name)); });
  document.getElementById('request-count').textContent = appState.data.requests.length;
  document.getElementById('request-count').hidden = !appState.data.requests.length;
  const openCount = appState.data.availability.filter(item => item.status === 'pending').length + appState.data.swaps.length;
  document.getElementById('open-count').textContent = openCount;
  document.getElementById('open-count').hidden = !openCount;
  document.querySelectorAll('.manager-controls').forEach(element => { element.style.display = manager ? '' : 'none'; });
  document.querySelectorAll('.manager-only').forEach(element => { element.style.display = appState.data.isManager ? '' : 'none'; });
  document.querySelector('.department-picker').hidden = appState.data.departments.length < 2;
  document.querySelectorAll('.inviter-only').forEach(element => { element.hidden = !appState.data.canInvite; });
  document.querySelectorAll('.ti-only').forEach(element => { element.hidden = !appState.data.canManageOrganizations; });
  document.getElementById('leader-note').hidden = appState.data.canInvite;
  document.getElementById('invite-button').hidden = !appState.data.isManager;
  document.querySelectorAll('.nav-item').forEach(button => button.classList.toggle('active', button.dataset.view === appState.view));
  document.querySelectorAll('.view-panel').forEach(panel => panel.classList.toggle('active', panel.id === `view-${appState.view}`));
  const titles = { schedule: 'Escala', team: 'Equipe', events: 'Eventos', availability: 'Avisos e trocas', organizations: 'Organizações' };
  document.getElementById('breadcrumb-current').textContent = titles[appState.view];
  document.getElementById('schedule-title').textContent = `Escala de ${dept}`;
  document.getElementById('schedule-subtitle').textContent = manager ? 'Revise as sugestões e confirme a escala do mês.' : 'Veja os eventos e a escala publicada da sua organização.';
  document.getElementById('schedule-eyebrow').textContent = manager ? 'GESTÃO DA EQUIPE' : dept.toLocaleUpperCase('pt-BR');
  renderDepartmentPicker();
  renderSchedule();
  renderTeam();
  renderEvents();
  renderAvailability();
  renderSwaps();
  renderReminders();
  renderMySchedule();
  renderRequests();
  renderInvites();
  renderOrganizations();
}

function renderDepartmentPicker() {
  const select = document.getElementById('department-select');
  select.innerHTML = appState.data.departments.map(department => `<option value="${esc(department.id)}">${esc(department.name)}</option>`).join('');
  select.value = appState.departmentId;
  select.disabled = appState.data.departments.length < 2;
  document.getElementById('month-select').value = appState.month;
}

function currentScale() {
  return appState.data.scales.find(scale => scale.departmentId === appState.departmentId && scale.month === appState.month) || { status: 'draft', responsibleUserId: '' };
}

function usersForDepartment() { return appState.data.users.filter(person => person.departmentId === appState.departmentId && person.active); }
function eventsForMonth() { return appState.data.events.filter(event => event.departmentId === appState.departmentId && event.date.startsWith(appState.month)).sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time)); }
function lookupPerson(id) { return appState.data.users.find(person => person.id === id); }

function renderSchedule() {
  const manager = isManager();
  const events = eventsForMonth();
  const tbody = document.getElementById('schedule-rows');
  const scale = currentScale();
  const openSlots = events.reduce((sum, event) => sum + rolesOf(event.departmentId).filter(role => !event.assignments?.[role]).length, 0);
  document.getElementById('stat-events').textContent = events.length;
  document.getElementById('stat-people').textContent = usersForDepartment().length;
  document.getElementById('stat-open').textContent = manager || scale.status === 'published' ? openSlots : 0;
  document.getElementById('balance-note').textContent = scale.status === 'published' ? 'Escala confirmada para a organização.' : 'A sugestão distribui as funções com equilíbrio.';
  document.getElementById('scale-status').innerHTML = `<span class="status-pill ${scale.status === 'published' ? 'done' : ''}">${scale.status === 'published' ? 'PUBLICADA' : 'RASCUNHO'}</span>`;
  document.getElementById('schedule-empty').classList.toggle('visible', !events.length);
  document.getElementById('empty-add-event').style.display = manager ? '' : 'none';
  document.getElementById('list-heading').textContent = `Eventos de ${monthLabel(appState.month)}`;
  document.getElementById('list-caption').textContent = manager ? 'Ajuste os nomes; uma pessoa só ocupa uma função por data.' : 'A escala publicada da sua organização.';
  document.getElementById('calendar-view').hidden = appState.calendarMode !== 'calendar';
  document.getElementById('schedule-list-view').hidden = appState.calendarMode !== 'list';
  document.getElementById('calendar-toggle').classList.toggle('active', appState.calendarMode === 'calendar');
  document.getElementById('list-toggle').classList.toggle('active', appState.calendarMode === 'list');
  document.getElementById('copy-scale-button').hidden = scale.status !== 'published' || !events.length;
  document.getElementById('schedule-head').innerHTML = `<th>DATA E HORA</th><th>EVENTO</th>${functionsOf(appState.departmentId).map(item => `<th>${dot(item.color)}${esc(item.name)}</th>`).join('')}<th></th>`;
  renderResponsible();
  tbody.innerHTML = events.map(event => {
    const date = parseDate(event.date);
    const eventAssignments = rolesOf(event.departmentId).map(role => {
      const highlighted = appState.conflictTarget?.eventId === event.id && appState.conflictTarget?.role === role;
      return `<td class="role-cell"><span class="role-cell-name">${roleDot(role, event.departmentId)}${esc(fullRoleName(role, event.departmentId))}</span><div class="conflict-slot ${highlighted ? 'conflict-target' : ''}" data-conflict-slot="${esc(event.id)}|${role}">${renderAssignment(event, role)}</div></td>`;
    }).join('');
    return `<tr><td class="event-date"><div class="date-day">${String(date.getDate()).padStart(2, '0')}</div><div class="date-month">${formatDate(event.date, { month: 'short' }).replace('.', '')}, ${formatDate(event.date, { weekday: 'short' }).replace('.', '')}<br>${esc(event.time)}</div></td><td class="event-name">${esc(event.name)}<span class="event-weekday">${esc(departmentName(event.departmentId))}</span></td>${eventAssignments}<td class="row-actions">${manager ? `<button class="row-menu" data-edit-event="${esc(event.id)}" title="Editar evento" aria-label="Editar evento">${icon('more')}</button>` : ''}</td></tr>`;
  }).join('');
  renderCalendar(events);
  if (appState.calendarDate && document.getElementById('calendar-day-dialog').open) renderCalendarDayDetails();
  document.querySelectorAll('[data-assignment]').forEach(select => select.addEventListener('change', () => saveAssignment(select)));
  tbody.querySelectorAll('[data-edit-event]').forEach(button => button.addEventListener('click', () => openEventDialog(appState.data.events.find(event => event.id === button.dataset.editEvent))));
}

function renderAssignment(event, role) {
  const selectedId = event.assignments?.[role] || '';
  if (!isManager(event.departmentId)) return `<span class="assignment-person ${selectedId ? '' : 'unassigned'}">${esc(lookupPerson(selectedId)?.name || (selectedId ? 'Conta removida' : 'A definir'))}</span>`;
  const people = usersForDepartment().sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  const option = person => {
    const disabled = person.id !== selectedId && isAssignedOnDate(person.id, event.date, event.departmentId, event.id, role);
    return `<option value="${esc(person.id)}" ${person.id === selectedId ? 'selected' : ''} ${disabled ? 'disabled' : ''}>${esc(person.name)} · ${roleTitle(person.role)}${disabled ? ' · já escalado' : ''}</option>`;
  };
  const group = (label, list) => list.length ? `<optgroup label="${esc(label)}">${list.map(option).join('')}</optgroup>` : '';
  const groups = group(`Faz ${fullRoleName(role, event.departmentId)}`, people.filter(person => person.skills.includes(role))) + group('Sem função definida', people.filter(person => !person.skills.length));
  const options = [`<option value="">${!groups ? 'Ninguém disponível' : selectedId ? 'Remover e sugerir próxima pessoa' : 'Sugerir próxima pessoa'}</option>`, groups];
  return `<select class="person-select ${selectedId ? 'assigned' : 'vacant'}" data-assignment="${esc(event.id)}|${role}" aria-label="${esc(fullRoleName(role, event.departmentId))} para ${esc(event.name)}">${options.join('')}</select>`;
}

function isAssignedOnDate(personId, date, departmentId, exceptEventId = '', exceptRole = '') {
  return appState.data.events.some(event => event.departmentId === departmentId && event.date === date && rolesOf(departmentId).some(role => !(event.id === exceptEventId && role === exceptRole) && event.assignments?.[role] === personId));
}

function renderCalendar(events) {
  const [year, month] = appState.month.split('-').map(Number);
  const firstDay = new Date(year, month - 1, 1).getDay();
  const offset = (firstDay + 6) % 7;
  const days = new Date(year, month, 0).getDate();
  const count = Math.ceil((offset + days) / 7) * 7;
  const today = localDate();
  const byDate = new Map();
  for (const event of events) {
    if (!byDate.has(event.date)) byDate.set(event.date, []);
    byDate.get(event.date).push(event);
  }
  const cells = [];
  for (let index = 0; index < count; index++) {
    const day = index - offset + 1;
    const date = new Date(year, month - 1, day, 12);
    const iso = localDate(date);
    const inMonth = day >= 1 && day <= days;
    const dayEvents = inMonth ? (byDate.get(iso) || []) : [];
    const items = dayEvents.map(event => `<article class="calendar-event" data-calendar-event="${esc(event.id)}"><div class="calendar-event-heading"><strong>${esc(event.name)}</strong><time>${esc(event.time)}</time></div><div class="calendar-roles">${rolesOf(event.departmentId).map(role => {
      const highlighted = appState.conflictTarget?.eventId === event.id && appState.conflictTarget?.role === role;
      const assigned = event.assignments?.[role] ? lookupPerson(event.assignments[role])?.name || 'Conta removida' : 'A definir';
      return `<div class="calendar-role ${highlighted ? 'conflict-target' : ''}" data-conflict-slot="${esc(event.id)}|${role}"><span class="calendar-role-name">${roleDot(role, event.departmentId)}${esc(fullRoleName(role, event.departmentId))}</span><strong class="calendar-assignee ${event.assignments?.[role] ? '' : 'unassigned'}">${esc(assigned)}</strong></div>`;
    }).join('')}</div></article>`).join('');
    const accessibleDate = formatDate(iso, { weekday: 'long', day: 'numeric', month: 'long' });
    cells.push(`<div class="calendar-day ${inMonth ? '' : 'outside-month'} ${dayEvents.length ? '' : 'no-events'} ${iso === today ? 'is-today' : ''}" data-date="${iso}"><div class="calendar-day-head"><button class="calendar-day-number" type="button" data-calendar-date="${iso}" aria-label="Abrir ${accessibleDate}${dayEvents.length ? `, ${dayEvents.length} evento${dayEvents.length === 1 ? '' : 's'}` : ''}">${date.getDate()}</button>${dayEvents.length > 1 ? `<small class="calendar-day-count">${dayEvents.length} eventos</small>` : ''}${iso === today ? '<small>Hoje</small>' : ''}</div>${items}</div>`);
  }
  document.getElementById('calendar-grid').innerHTML = cells.join('');
  document.getElementById('calendar-empty').hidden = events.length > 0;
  document.querySelectorAll('[data-calendar-date]').forEach(button => button.addEventListener('click', () => openCalendarDay(button.dataset.calendarDate)));
}

function openCalendarDay(date) {
  appState.calendarDate = date;
  renderCalendarDayDetails();
  const dialog = document.getElementById('calendar-day-dialog');
  if (!dialog.open) dialog.showModal();
}

function renderCalendarDayDetails() {
  if (!appState.calendarDate || !appState.data) return;
  const events = appState.data.events.filter(event => event.departmentId === appState.departmentId && event.date === appState.calendarDate).sort((a, b) => a.time.localeCompare(b.time) || a.name.localeCompare(b.name, 'pt-BR'));
  document.getElementById('calendar-day-title').textContent = formatDate(appState.calendarDate, { weekday: 'long', day: 'numeric', month: 'long' });
  const content = document.getElementById('calendar-day-details');
  content.innerHTML = events.length ? events.map(event => `<article class="calendar-detail-event"><div class="calendar-detail-heading"><h3>${esc(event.name)}</h3><time>${esc(event.time)}</time></div><div class="calendar-detail-roles">${rolesOf(event.departmentId).map(role => `<div class="calendar-detail-role"><span>${roleDot(role, event.departmentId)}${esc(fullRoleName(role, event.departmentId))}</span>${renderAssignment(event, role)}</div>`).join('')}</div></article>`).join('') : '<div class="calendar-day-empty">Nenhum evento cadastrado nesta data.</div>';
  content.querySelectorAll('[data-assignment]').forEach(select => select.addEventListener('change', () => saveAssignment(select)));
}

function closeCalendarDay() {
  document.getElementById('calendar-day-dialog').close();
  appState.calendarDate = null;
}

async function saveAssignment(select) {
  const [eventId, role] = select.dataset.assignment.split('|');
  const personId = select.value;
  const previousPersonId = appState.data.events.find(event => event.id === eventId)?.assignments?.[role] || '';
  const hadConflict = Boolean(appState.pendingConflict);
  try {
    const result = await api(`/api/events/${eventId}/assignment`, { method: 'PUT', body: { role, personId } });
    await loadApp();
    if (hadConflict && !appState.pendingConflict) toast('Conflito resolvido. O alerta foi desativado.');
    else if (!personId && result.replacement) toast(`${lookupPerson(previousPersonId)?.name || 'A pessoa'} saiu; ${lookupPerson(result.replacement)?.name || 'a próxima pessoa'} assumiu.${result.rebalancedEvents ? ` ${result.rebalancedEvents} data${result.rebalancedEvents === 1 ? '' : 's'} seguinte${result.rebalancedEvents === 1 ? '' : 's'} redistribuída${result.rebalancedEvents === 1 ? '' : 's'}.` : ''}`);
    else if (!personId) toast(result.rebalancedEvents ? `Sem outra pessoa disponível para essa vaga. ${result.rebalancedEvents} data${result.rebalancedEvents === 1 ? '' : 's'} seguinte${result.rebalancedEvents === 1 ? '' : 's'} redistribuída${result.rebalancedEvents === 1 ? '' : 's'}.` : 'Sem outra pessoa disponível para essa vaga.');
    else toast(`Escala atualizada.${result.rebalancedEvents ? ` ${result.rebalancedEvents} datas seguintes redistribuídas.` : ' Não há datas seguintes neste mês.'}`);
  } catch (error) {
    if (error.status === 409) {
      const event = appState.data.events.find(item => item.id === eventId);
      beginBlockedConflict(event, role, personId, error.message);
      await loadApp().catch(() => {});
      return;
    }
    toast(error.message);
    render();
  }
}

function renderResponsible() {
  const select = document.getElementById('responsible-select');
  const scale = currentScale();
  const managers = appState.data.users.filter((person, index, all) => all.findIndex(item => item.id === person.id && (item.departmentId === person.departmentId || item.role === 'ti')) === index && person.active && ['ti', 'admin', 'leader'].includes(person.role) && (person.role === 'ti' || person.departmentId === appState.departmentId));
  select.innerHTML = managers.map(person => `<option value="${esc(person.id)}">${esc(person.name)} · ${roleTitle(person.role)}</option>`).join('') || '<option value="">Sem responsável cadastrado</option>';
  select.value = managers.some(person => person.id === scale.responsibleUserId) ? scale.responsibleUserId : (managers[0]?.id || '');
  select.disabled = !managers.length;
}

function renderTeam() {
  const groups = document.getElementById('team-groups');
  if (!appState.data.isManager) return;
  const personRow = person => {
    const skills = skillTags(person);
    const details = [person.phone, person.hasLogin ? `login ${person.username}` : 'sem acesso ao app'].filter(Boolean).join(' · ');
    const actions = person.active
      ? (person.editLevel ? `<button class="small-action" data-edit-person="${esc(person.id)}|${esc(person.departmentId)}">${person.editLevel !== 'skills' ? 'Editar' : 'Funções'}</button>` : '')
      : (person.editLevel === 'full' ? `<button class="small-action" data-restore-person="${esc(person.id)}">Reativar</button>` : '');
    return `<div class="person-row ${person.active ? '' : 'inactive'}">${avatar(person)}<div class="person-name"><button type="button" class="name-link" data-person-card="${esc(person.id)}|${esc(person.departmentId)}" title="Ver ficha">${esc(person.name)}</button> ${person.active ? rankTag(person.role) : '<span class="role-readonly">Removido</span>'}<small class="person-subline">${esc(details)}</small><span class="team-skills">${skills}</span></div>${actions}</div>`;
  };
  const byName = (a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name, 'pt-BR');
  groups.innerHTML = appState.data.departments.filter(department => isManager(department.id)).map(department => {
    const people = appState.data.users.filter(person => person.departmentId === department.id).sort(byName);
    return `<section class="team-group"><div class="team-group-head"><div><h2>${esc(department.name)}</h2><p>${department.functions.map(item => esc(item.name)).join(' · ')}</p></div><span class="team-count">${people.filter(person => person.active).length}</span></div><div class="person-list">${people.map(personRow).join('') || '<div class="team-placeholder">Ninguém nesta organização ainda.</div>'}</div></section>`;
  }).join('');
  groups.querySelectorAll('[data-edit-person]').forEach(button => button.addEventListener('click', () => openPersonDialog(lookupRow(button.dataset.editPerson))));
  groups.querySelectorAll('[data-restore-person]').forEach(button => button.addEventListener('click', () => setPersonActive(button.dataset.restorePerson, true)));
}

function lookupRow(key) { const [id, departmentId] = key.split('|'); return appState.data.users.find(person => person.id === id && person.departmentId === departmentId); }

const PROFILE_FIELDS = [
  { id: 'churchRole', label: 'Função eclesiástica', attrs: 'maxlength="60" list="church-roles" placeholder="Ex.: Cooperador"' },
  { id: 'churchRecord', label: 'Registro na igreja', attrs: 'maxlength="30" placeholder="Número de membro"' },
  { id: 'baptismDate', label: 'Data de batismo', date: true },
  { id: 'birthDate', label: 'Data de nascimento', date: true },
  { id: 'birthplace', label: 'Naturalidade', attrs: 'maxlength="80" placeholder="Cidade e estado"' },
  { id: 'maritalStatus', label: 'Estado civil', options: ['Solteiro(a)', 'Casado(a)', 'União estável', 'Divorciado(a)', 'Separado(a)', 'Viúvo(a)'] },
  { id: 'rg', label: 'RG', attrs: 'maxlength="25"' },
  { id: 'cpf', label: 'CPF', attrs: 'inputmode="numeric" maxlength="14" placeholder="000.000.000-00"' },
];
function formatCpf(value) { return value.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4'); }

document.querySelectorAll('[data-profile-form]').forEach(box => {
  const prefix = box.dataset.profileForm;
  box.innerHTML = `<summary>Dados da ficha <span class="optional">opcional</span></summary><p class="field-hint">Preencha só o que quiser. A liderança das organizações da pessoa e o TI veem estes dados na ficha.</p><div class="profile-grid">${PROFILE_FIELDS.map(field => `<div><label for="${prefix}-${field.id}">${field.label}</label>${field.options
    ? `<select id="${prefix}-${field.id}" data-profile-field="${field.id}"><option value="">Não informado</option>${field.options.map(option => `<option>${option}</option>`).join('')}</select>`
    : `<input id="${prefix}-${field.id}" data-profile-field="${field.id}" autocomplete="off" ${field.date ? `type="date" min="1900-01-01" max="${localDate()}"` : field.attrs} />`}</div>`).join('')}</div>`;
});
// A ficha só é buscada quando a pessoa abre essa parte; sem buscar, o formulário não a envia e nada se apaga.
function resetProfileForm(prefix, userId = '') {
  const box = document.querySelector(`[data-profile-form="${prefix}"]`);
  box.open = false;
  box.dataset.owner = userId;
  if (userId) delete box.dataset.ready; else box.dataset.ready = '1';
  box.querySelectorAll('[data-profile-field]').forEach(field => { field.value = ''; field.disabled = Boolean(userId); });
}
document.querySelectorAll('[data-profile-form]').forEach(box => box.addEventListener('toggle', async () => {
  const userId = box.dataset.owner;
  if (!box.open || box.dataset.ready || !userId) return;
  let profile;
  try { profile = await api(`/api/users/${userId}/profile?documents=1`); } catch (error) { toast(error.message); box.open = false; return; }
  if (box.dataset.owner !== userId || !box.open) return;
  box.querySelectorAll('[data-profile-field]').forEach(field => { const value = profile[field.dataset.profileField] || ''; field.value = field.dataset.profileField === 'cpf' ? formatCpf(value) : value; field.disabled = false; });
  box.dataset.ready = '1';
}));
// Ao fechar, os dados saem da página.
for (const prefix of ['account', 'person']) document.getElementById(`${prefix}-dialog`).addEventListener('close', () => { const box = document.querySelector(`[data-profile-form="${prefix}"]`); resetProfileForm(prefix, box.dataset.owner); });
document.getElementById('card-dialog').addEventListener('close', () => { document.getElementById('person-card').innerHTML = ''; });
function pickedProfile(prefix) {
  const box = document.querySelector(`[data-profile-form="${prefix}"]`);
  return box.dataset.ready ? Object.fromEntries([...box.querySelectorAll('[data-profile-field]')].map(field => [field.dataset.profileField, field.value])) : undefined;
}

async function openPersonCard(person) {
  let profile;
  try { profile = await api(`/api/users/${person.id}/profile`); } catch (error) { toast(error.message); return; }
  const functions = appState.data.organizations.find(item => item.id === person.departmentId)?.functions || [];
  const facts = [
    ['Organização', person.organizations.join(', ')],
    ['O que faz', functions.filter(item => person.skills.includes(item.id)).map(item => item.name).join(', ') || 'Qualquer função'],
    ['Nível de acesso', roleTitle(person.role)],
    ['Telefone', person.phone],
    ['Login', person.username || 'Sem acesso ao app'],
    ...PROFILE_FIELDS.map(field => {
      const value = profile[field.id] || '';
      return [field.label, field.date && value ? formatDate(value, { day: '2-digit', month: '2-digit', year: 'numeric' }) : field.id === 'cpf' ? formatCpf(value) : value];
    }),
    ['Cadastro', person.createdAt ? new Intl.DateTimeFormat('pt-BR').format(new Date(person.createdAt)) : ''],
  ];
  document.getElementById('person-card').innerHTML = `${avatar(person, 'photo-3x4')}<div><h3>${esc(person.name)}</h3><dl>${facts.map(([label, value]) => `<div><dt>${label}</dt><dd${value ? '' : ' class="missing"'}${label === 'RG' || label === 'CPF' ? ` data-document="${label.toLowerCase()}"` : ''}>${esc(value || 'Não informado')}</dd></div>`).join('')}</dl>${profile.rg || profile.cpf ? '<button type="button" class="small-action" id="show-documents">Mostrar RG e CPF</button>' : ''}</div>`;
  document.getElementById('show-documents')?.addEventListener('click', async event => {
    const button = event.currentTarget;
    try {
      const { rg, cpf } = await api(`/api/users/${person.id}/profile?documents=1`);
      if (!button.isConnected) return;
      if (rg) document.querySelector('[data-document="rg"]').textContent = rg;
      if (cpf) document.querySelector('[data-document="cpf"]').textContent = formatCpf(cpf);
      button.remove();
    } catch (error) { toast(error.message); }
  });
  document.getElementById('card-dialog').showModal();
}

function renderRequests() {
  const section = document.getElementById('request-section');
  const requests = appState.data.requests;
  section.hidden = !requests.length;
  document.getElementById('request-list').innerHTML = requests.map((person, index) => `<div class="person-row">${avatar(person)}<div class="person-name"><button type="button" class="name-link" data-request-card="${index}" title="Ver ficha">${esc(person.name)}</button><small class="person-subline">Quer entrar em <b>${esc(departmentName(person.departmentId))}</b> · já está em ${esc(person.organizations.join(', '))}</small><span class="team-skills">${skillTags(person)}</span></div><div class="event-row-actions"><button class="small-action approve" data-answer-request="${index}" data-approve="1">Confirmar</button><button class="small-action danger" data-answer-request="${index}">Recusar</button></div></div>`).join('');
  section.querySelectorAll('[data-request-card]').forEach(button => button.addEventListener('click', () => openPersonCard(requests[button.dataset.requestCard])));
  section.querySelectorAll('[data-answer-request]').forEach(button => button.addEventListener('click', async () => {
    const person = requests[button.dataset.answerRequest];
    const approve = Boolean(button.dataset.approve);
    if (!approve && !confirm(`Recusar o pedido de ${person.name}?`)) return;
    try {
      await api(`/api/memberships/${person.departmentId}/${person.id}`, { method: 'PUT', body: { approve } });
      await loadApp();
      toast(approve ? `${person.name} agora faz parte de ${departmentName(person.departmentId)}.` : 'Pedido recusado.');
    } catch (error) { toast(error.message); await loadApp().catch(() => {}); }
  }));
}

function renderMySchedule() {
  const user = currentUser();
  const mine = appState.data.events.filter(event => event.date >= localDate() && appState.data.scales.some(scale => scale.status === 'published' && scale.departmentId === event.departmentId && scale.month === event.date.slice(0, 7)))
    .flatMap(event => rolesOf(event.departmentId).filter(role => event.assignments?.[role] === user.id).map(role => ({ event, role })))
    .sort((a, b) => a.event.date.localeCompare(b.event.date) || a.event.time.localeCompare(b.event.time));
  document.getElementById('my-schedule').hidden = appState.data.isManager && !mine.length;
  document.getElementById('my-schedule-list').innerHTML = mine.slice(0, 6).map(({ event, role }) => `<div class="my-event"><strong>${formatDate(event.date, { weekday: 'short', day: 'numeric', month: 'short' })} · ${esc(event.time)}</strong><span>${esc(event.name)}</span><small>${roleDot(role, event.departmentId)}${esc(fullRoleName(role, event.departmentId))} · ${esc(departmentName(event.departmentId))}</small>${appState.data.swaps.some(swap => swap.eventId === event.id && swap.role === role) ? '<small class="swap-pending">Troca pedida, aguardando a liderança</small>' : event.date < appState.data.swapFrom ? '<small>Prazo de troca encerrado. Fale com a liderança.</small>' : `<button type="button" class="small-action" data-ask-swap="${esc(event.id)}|${esc(role)}">Pedir troca</button>`}</div>`).join('') || '<p class="rail-description">Você ainda não está em nenhuma escala publicada.</p>';
}

function eventLabel(event) { return `${formatDate(event.date, { weekday: 'short', day: 'numeric', month: 'short' })} · ${event.time} · ${event.name}`; }

function renderSwaps() {
  const swaps = appState.data.swaps;
  document.getElementById('swap-section').hidden = !swaps.length;
  const list = document.getElementById('swap-list');
  list.innerHTML = swaps.map((swap, index) => {
    const event = appState.data.events.find(item => item.id === swap.eventId);
    const target = appState.data.events.find(item => item.id === swap.targetEventId);
    return `<div class="person-row">${avatar(swap.user)}<div class="person-name">${esc(swap.user.name)} ${rankTag(swap.user.role)}<small class="person-subline">Quer sair de <b>${esc(eventLabel(event))}</b></small><small class="person-subline">${target ? `Prefere <b>${esc(eventLabel(target))}</b>` : 'Aceita outro dia'} · ${esc(fullRoleName(swap.role, event.departmentId))} · ${esc(departmentName(event.departmentId))}</small>${swap.note ? `<small class="person-subline">“${esc(swap.note)}”</small>` : ''}</div><div class="event-row-actions">${swap.canResolve ? `<button class="small-action approve" data-choose-swap="${index}">Escolher o dia</button>` : ''}<button class="small-action danger" data-drop-swap="${index}">${swap.userId === currentUser().id ? 'Cancelar pedido' : 'Recusar'}</button></div></div>`;
  }).join('');
  list.querySelectorAll('[data-choose-swap]').forEach(button => button.addEventListener('click', () => { const swap = swaps[button.dataset.chooseSwap]; openSwapDialog(swap.eventId, swap.role, swap); }));
  list.querySelectorAll('[data-drop-swap]').forEach(button => button.addEventListener('click', async () => {
    const swap = swaps[button.dataset.dropSwap];
    const own = swap.userId === currentUser().id;
    if (!confirm(own ? 'Cancelar o pedido de troca? Você continua no mesmo dia.' : `Recusar a troca de ${swap.user.name}? A pessoa continua no mesmo dia.`)) return;
    try { await api(`/api/swaps/${swap.id}`, { method: 'DELETE' }); await loadApp(); toast(own ? 'Pedido cancelado.' : 'Pedido recusado.'); }
    catch (error) { toast(error.message); await loadApp().catch(() => {}); }
  }));
}

// Sem `swap`, a pessoa está pedindo; com ele, a liderança está escolhendo o dia.
async function openSwapDialog(eventId, role, swap = null) {
  let options;
  try { options = await api(`/api/swaps/options?event=${encodeURIComponent(eventId)}&role=${encodeURIComponent(role)}`); } catch (error) { toast(error.message); return; }
  if (!swap) options = options.filter(item => !item.conflict);
  const event = appState.data.events.find(item => item.id === eventId);
  appState.swapEdit = { eventId, role, swapId: swap?.id || '' };
  document.getElementById('swap-form').reset();
  document.getElementById('swap-title').textContent = swap ? `Trocar o dia de ${swap.user.name}` : 'Pedir troca de dia';
  document.getElementById('swap-current').textContent = `Dia atual: ${eventLabel(event)} · ${fullRoleName(role, event.departmentId)}`;
  const free = options.filter(item => !item.conflict);
  const wanted = swap?.targetEventId && options.find(item => item.eventId === swap.targetEventId);
  document.getElementById('swap-hint').textContent = !swap ? 'Escolha o dia que prefere. A liderança confirma, e até lá você continua no dia atual.'
    : wanted?.conflict ? `O dia que a pessoa pediu dá conflito: ${wanted.conflict} Escolha outro dia.`
      : free.length ? 'Os dias com conflito não podem ser escolhidos.' : 'Nenhum dia publicado está livre de conflito. Publique outro mês, ajuste a escala à mão ou recuse o pedido.';
  const row = item => `<label class="swap-option ${item.conflict ? 'blocked' : ''}"><input type="radio" name="swap-target" value="${esc(item.eventId)}" ${item.conflict ? 'disabled' : ''} ${swap && !item.conflict && item.eventId === swap.targetEventId ? 'checked' : ''} required /><span><strong>${esc(eventLabel(item))}</strong><small>${item.conflict ? `Conflito: ${esc(item.conflict)}` : item.personName ? `Troca com ${esc(item.personName)}` : 'Vaga aberta'}${swap && item.eventId === swap.targetEventId ? ' · dia pedido' : ''}</small></span></label>`;
  document.getElementById('swap-options').innerHTML = (swap ? '' : '<label class="swap-option"><input type="radio" name="swap-target" value="" checked /><span><strong>Qualquer outro dia</strong><small>A liderança escolhe</small></span></label>') + [...free, ...options.filter(item => item.conflict)].map(row).join('');
  document.getElementById('swap-note-field').hidden = Boolean(swap);
  document.getElementById('swap-save').textContent = swap ? 'Confirmar troca' : 'Pedir troca';
  document.getElementById('swap-save').disabled = Boolean(swap) && !free.length;
  document.getElementById('swap-dialog').showModal();
}

async function saveSwap(event) {
  event.preventDefault();
  const { eventId, role, swapId } = appState.swapEdit;
  const targetEventId = document.querySelector('[name="swap-target"]:checked')?.value || '';
  const button = document.getElementById('swap-save');
  button.disabled = true;
  try {
    if (swapId) await api(`/api/swaps/${swapId}`, { method: 'PUT', body: { targetEventId } });
    else await api('/api/swaps', { method: 'POST', body: { eventId, role, targetEventId, note: document.getElementById('swap-note').value } });
    document.getElementById('swap-dialog').close();
    await loadApp();
    toast(swapId ? 'Troca feita. As pessoas foram avisadas.' : 'Pedido enviado para a liderança.');
  } catch (error) {
    toast(error.message);
    // A escala mudou enquanto a janela estava aberta: mostra os dias de novo.
    const swap = appState.data.swaps.find(item => item.id === swapId);
    document.getElementById('swap-dialog').close();
    if (error.status === 409) await openSwapDialog(eventId, role, swap); else await loadApp().catch(() => {});
    toast(error.message);
  } finally { if (!document.getElementById('swap-dialog').open) button.disabled = false; }
}

function fillDepartmentSelect(select, value, allowed = isAdmin) {
  const departments = appState.data.departments.filter(item => allowed(item.id));
  if (!departments.some(item => item.id === value)) value = departments[0]?.id;
  select.innerHTML = departments.map(item => `<option value="${esc(item.id)}">${esc(item.name)}</option>`).join('');
  select.value = value;
  select.disabled = departments.length < 2;
}
function renderPersonSkills(selected) {
  const departmentId = appState.editingLevel === 'full' ? document.getElementById('person-department').value : appState.editingDepartmentId;
  document.getElementById('person-skills').innerHTML = skillPicker(departmentId, functionsOf(departmentId), selected);
  document.getElementById('person-skill-help').textContent = skillHelp(functionsOf(departmentId));
}

function openPersonDialog(person = null) {
  appState.editingPersonId = person?.id || null;
  const level = person?.editLevel || 'full';
  const full = level === 'full';
  appState.editingLevel = level;
  appState.editingDepartmentId = person?.departmentId || '';
  const self = person?.id === currentUser().id;
  document.getElementById('person-form').reset();
  document.getElementById('person-dialog-title').textContent = person ? person.name : 'Adicionar pessoa';
  document.querySelectorAll('.person-identity').forEach(element => { element.hidden = !full; });
  document.getElementById('person-role-field').hidden = level === 'skills';
  document.getElementById('person-name').required = full;
  document.getElementById('person-name').value = person?.name || '';
  document.getElementById('person-phone').value = person?.phone || '';
  document.getElementById('person-username').value = person?.username || '';
  document.getElementById('person-password-label').textContent = person?.hasLogin ? 'Nova senha (deixe vazio para manter)' : 'Senha inicial';
  document.getElementById('person-password-field').hidden = self;
  fillDepartmentSelect(document.getElementById('person-department'), person?.departmentId || appState.departmentId);
  if (person && !person.primary) document.getElementById('person-department').disabled = true;
  const role = document.getElementById('person-role');
  role.innerHTML = appState.data.assignableRoles.map(item => `<option value="${item}">${roleTitle(item)}</option>`).join('');
  role.value = person?.role || 'member';
  role.disabled = self;
  renderPersonSkills(person?.skills || []);
  if (full) resetProfileForm('person', person?.id);
  document.getElementById('person-remove').hidden = !person || level === 'skills' || self;
  document.getElementById('person-save').textContent = person ? 'Salvar alterações' : 'Adicionar pessoa';
  document.getElementById('person-dialog').showModal();
}

function releasedNotice(count) { return count ? ` ${count} vaga${count === 1 ? ' futura ficou' : 's futuras ficaram'} em aberto; revise e publique a escala de novo.` : ''; }

async function savePerson(event) {
  event.preventDefault();
  const id = appState.editingPersonId;
  const button = document.getElementById('person-save');
  const field = name => document.getElementById(`person-${name}`).value.trim();
  const body = { skills: pickedSkills(document.getElementById('person-skills')) };
  if (id) body.membershipId = appState.editingDepartmentId;
  if (appState.editingLevel !== 'skills') body.role = field('role');
  if (appState.editingLevel === 'full') Object.assign(body, { name: field('name'), phone: field('phone'), departmentId: field('department'), username: field('username'), password: document.getElementById('person-password').value, profile: pickedProfile('person') });
  button.disabled = true;
  try {
    const result = await api(id ? `/api/users/${id}` : '/api/users', { method: id ? 'PUT' : 'POST', body });
    document.getElementById('person-dialog').close();
    await loadApp();
    toast(id ? `Cadastro atualizado.${releasedNotice(result.released)}` : 'Pessoa adicionada à equipe.');
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
}

async function setPersonActive(id, active) {
  const person = lookupPerson(id);
  const membershipId = active ? person.departmentId : appState.editingDepartmentId;
  if (!active && !confirm(`Remover ${person.name} da equipe? A pessoa sai das próximas escalas de ${departmentName(membershipId)} e deixa de ver essa organização.`)) return;
  try {
    const result = await api(`/api/users/${id}/active`, { method: 'PUT', body: { active, membershipId } });
    document.getElementById('person-dialog').close();
    await loadApp();
    toast(active ? 'Pessoa reativada.' : `Pessoa removida da equipe.${releasedNotice(result.released)}`);
  } catch (error) { toast(error.message); }
}

function inviteLink(invite) { return `${location.origin}/#convite=${invite.token}`; }
async function copyText(text, message) {
  try { await navigator.clipboard.writeText(text); toast(message); }
  catch { prompt('Copie o texto abaixo:', text); }
}
function shareInvite(invite) {
  const text = `Você foi convidado para a escala de ${departmentName(invite.departmentId)}. Crie sua conta por este link: ${inviteLink(invite)}`;
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
}

function renderInviteRoles() {
  const roles = appState.data.invitableRoles[document.getElementById('invite-department').value] || [];
  document.getElementById('invite-role').innerHTML = roles.map(role => `<option value="${role}">${roleTitle(role)}</option>`).join('');
  document.getElementById('invite-uses').disabled = false;
}

function openInviteDialog() {
  document.getElementById('invite-form').reset();
  document.getElementById('invite-form').hidden = false;
  document.getElementById('invite-result').hidden = true;
  fillDepartmentSelect(document.getElementById('invite-department'), appState.departmentId, isManager);
  renderInviteRoles();
  document.getElementById('invite-dialog').showModal();
}

async function createInvite(event) {
  event.preventDefault();
  const value = name => document.getElementById(`invite-${name}`).value;
  try {
    const invite = await api('/api/invites', { method: 'POST', body: { departmentId: value('department'), role: value('role'), days: Number(value('days')), multiple: value('uses') === 'many' } });
    document.getElementById('invite-form').hidden = true;
    document.getElementById('invite-result').hidden = false;
    document.getElementById('invite-link').value = inviteLink(invite);
    document.getElementById('invite-copy').onclick = () => copyText(inviteLink(invite), 'Link copiado.');
    document.getElementById('invite-whatsapp').onclick = () => shareInvite(invite);
    await loadApp();
  } catch (error) { toast(error.message); }
}

function renderInvites() {
  const section = document.getElementById('invite-section');
  const invites = appState.data.invites;
  section.hidden = !invites.length;
  document.getElementById('invite-list').innerHTML = invites.map(invite => `<div class="person-row"><div class="person-name">${esc(departmentName(invite.departmentId))} ${rankTag(invite.role)}<small class="person-subline">${invite.maxUses ? 'Vale para uma pessoa' : `Vale para várias pessoas · ${invite.uses} já entraram`} · vence em ${new Intl.DateTimeFormat('pt-BR', { day: 'numeric', month: 'long' }).format(new Date(invite.expiresAt))}</small></div><div class="event-row-actions"><button class="small-action" data-copy-invite="${esc(invite.id)}">Copiar link</button><button class="small-action danger" data-cancel-invite="${esc(invite.id)}">Cancelar</button></div></div>`).join('');
  section.querySelectorAll('[data-copy-invite]').forEach(button => button.addEventListener('click', () => copyText(inviteLink(invites.find(invite => invite.id === button.dataset.copyInvite)), 'Link copiado.')));
  section.querySelectorAll('[data-cancel-invite]').forEach(button => button.addEventListener('click', async () => {
    if (!confirm('Cancelar este convite? O link para de funcionar.')) return;
    try { await api(`/api/invites/${button.dataset.cancelInvite}`, { method: 'DELETE' }); await loadApp(); toast('Convite cancelado.'); }
    catch (error) { toast(error.message); }
  }));
}

function renderOrganizations() {
  const list = document.getElementById('organization-list');
  list.innerHTML = appState.data.departments.filter(department => isManager(department.id)).map(department => {
    const people = appState.data.users.filter(person => person.departmentId === department.id && person.active).length;
    return `<article class="event-row"><div class="event-row-copy"><strong>${esc(department.name)}</strong><small>${people} pessoa${people === 1 ? '' : 's'}</small><span class="team-skills">${department.functions.map(item => `<i class="mini-role">${dot(item.color)}${esc(item.name)}</i>`).join('')}</span></div><div class="event-row-actions"><button class="small-action" data-edit-organization="${esc(department.id)}">Editar funções</button>${appState.data.canManageOrganizations ? `<button class="small-action danger" data-delete-organization="${esc(department.id)}">Excluir</button>` : ''}</div></article>`;
  }).join('');
  list.querySelectorAll('[data-edit-organization]').forEach(button => button.addEventListener('click', () => openOrganizationDialog(appState.data.departments.find(item => item.id === button.dataset.editOrganization))));
  list.querySelectorAll('[data-delete-organization]').forEach(button => button.addEventListener('click', async () => {
    if (!confirm(`Excluir a organização ${departmentName(button.dataset.deleteOrganization)}?`)) return;
    try { await api(`/api/organizations/${button.dataset.deleteOrganization}`, { method: 'DELETE' }); await loadApp(); toast('Organização excluída.'); }
    catch (error) { toast(error.message); }
  }));
}

function addFunctionRow(item = { id: '', name: '', exclusive: false }) {
  const row = document.createElement('div');
  row.className = 'function-row';
  row.dataset.functionId = item.id;
  row.innerHTML = `<input class="function-name" aria-label="Nome da função" maxlength="30" required placeholder="Ex.: Som" value="${esc(item.name)}" /><label class="check-label"><input type="checkbox" class="function-exclusive" ${item.exclusive ? 'checked' : ''} />Equipe separada</label><button type="button" class="small-action danger" aria-label="Remover função">Remover</button>`;
  row.querySelector('button').addEventListener('click', () => row.remove());
  document.getElementById('function-rows').append(row);
  return row;
}

function openOrganizationDialog(department = null, targetSelectId = '') {
  appState.organizationTarget = targetSelectId;
  appState.editingOrganizationId = department?.id || null;
  document.getElementById('organization-dialog-title').textContent = department ? 'Editar organização' : 'Nova organização';
  document.getElementById('organization-name').value = department?.name || '';
  document.getElementById('organization-name').disabled = Boolean(department) && !isAdmin(department.id);
  document.getElementById('function-rows').innerHTML = '';
  if (department) department.functions.forEach(addFunctionRow); else addFunctionRow();
  document.getElementById('organization-dialog').showModal();
}

async function saveOrganization(event) {
  event.preventDefault();
  const id = appState.editingOrganizationId;
  const functions = [...document.querySelectorAll('.function-row')].map(row => ({ id: row.dataset.functionId, name: row.querySelector('.function-name').value, exclusive: row.querySelector('.function-exclusive').checked }));
  const removed = functionsOf(id).filter(item => !functions.some(entry => entry.id === item.id));
  if (removed.length && !confirm(`Remover ${removed.map(item => item.name).join(', ')}? A função sai do cadastro das pessoas e das escalas.`)) return;
  try {
    const result = await api(id ? `/api/organizations/${id}` : '/api/organizations', { method: id ? 'PUT' : 'POST', body: { name: document.getElementById('organization-name').value, functions } });
    document.getElementById('organization-dialog').close();
    const target = document.getElementById(appState.organizationTarget);
    if (!id && !target) appState.departmentId = result.id;
    await loadApp();
    if (!id && target) {
      fillDepartmentSelect(target, result.id);
      target.dispatchEvent(new Event('change'));
    }
    toast(id ? `Organização atualizada.${releasedNotice(result.released)}` : 'Organização criada. Agora adicione ou convide as pessoas.');
  } catch (error) { toast(error.message); }
}

function openAccountDialog() {
  document.getElementById('account-form').reset();
  document.getElementById('account-name').value = currentUser().name;
  document.getElementById('account-phone').value = currentUser().phone || '';
  document.getElementById('account-username').value = currentUser().username;
  resetProfileForm('account', currentUser().id);
  renderAccountPhoto();
  renderMemberships();
  document.getElementById('account-dialog').showModal();
}

function renderAccountPhoto() {
  document.getElementById('account-photo').innerHTML = avatar(currentUser(), 'photo-3x4');
  document.getElementById('photo-remove').hidden = !currentUser().photo;
}

// Recorta em 3x4 e reduz no próprio aparelho, para a foto subir rápido e ocupar pouco espaço.
async function photoFromFile(file) {
  const image = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  canvas.width = 360; canvas.height = 480;
  const scale = Math.max(canvas.width / image.width, canvas.height / image.height);
  const width = image.width * scale, height = image.height * scale;
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
  return canvas.toDataURL('image/jpeg', 0.82);
}
async function savePhoto(image) {
  await api('/api/account/photo', { method: 'PUT', body: { image } });
  await loadApp();
  renderAccountPhoto();
  toast(image ? 'Foto atualizada.' : 'Foto removida.');
}

function renderMemberships() {
  const memberships = currentUser().memberships;
  document.getElementById('membership-list').innerHTML = memberships.map(item => `<div class="membership-row"><span>${esc(item.name)}</span><span class="status-pill ${item.status === 'active' ? 'done' : ''}">${item.status === 'pending' ? 'Aguardando confirmação' : item.primary ? 'Principal' : 'Confirmada'}</span>${item.primary ? '' : `<button type="button" class="small-action danger" data-leave="${esc(item.departmentId)}">${item.status === 'pending' ? 'Cancelar' : 'Sair'}</button>`}</div>`).join('');
  document.querySelectorAll('[data-leave]').forEach(button => button.addEventListener('click', async () => {
    const membership = memberships.find(item => item.departmentId === button.dataset.leave);
    if (membership.status === 'active' && !confirm(`Sair de ${membership.name}? Você sai das próximas escalas dessa organização.`)) return;
    try { await api(`/api/memberships/${membership.departmentId}`, { method: 'DELETE' }); await loadApp(); renderMemberships(); toast('Pronto.'); }
    catch (error) { toast(error.message); }
  }));
  const available = appState.data.organizations.filter(item => !memberships.some(entry => entry.departmentId === item.id));
  const select = document.getElementById('join-department');
  document.getElementById('join-form').hidden = !available.length;
  select.innerHTML = `<option value="">Escolha a organização</option>${available.map(item => `<option value="${esc(item.id)}">${esc(item.name)}</option>`).join('')}`;
  if (available.some(item => item.id === appState.joinTarget)) select.value = appState.joinTarget;
  appState.joinTarget = '';
  renderJoinSkills();
}
function renderJoinSkills() {
  const organization = appState.data.organizations.find(item => item.id === document.getElementById('join-department').value);
  document.getElementById('join-details').hidden = !organization;
  if (organization) document.getElementById('join-skills').innerHTML = skillPicker(organization.id, organization.functions);
}
async function requestMembership(event) {
  event.preventDefault();
  try {
    const { status } = await api('/api/memberships', { method: 'POST', body: { departmentId: document.getElementById('join-department').value, skills: pickedSkills(event.target) } });
    await loadApp();
    renderMemberships();
    toast(status === 'active' ? 'Organização adicionada.' : 'Pedido enviado. Você verá a escala quando a liderança confirmar.');
  } catch (error) { toast(error.message); }
}

function promptMissingData(weakPassword = false) {
  const missingName = currentUser().name.trim().split(/\s+/).length < 2;
  if (!weakPassword && !missingName && !appState.joinTarget) { showGuideOnce(); return; }
  openAccountDialog();
  if (weakPassword) toast('Sua senha é fácil de adivinhar. Escolha uma nova agora.');
  else if (missingName) toast('Complete seu cadastro com nome e sobrenome.');
  else document.getElementById('join-form').scrollIntoView({ block: 'center' });
}

async function saveAccount(event) {
  event.preventDefault();
  const value = name => document.getElementById(`account-${name}`).value;
  try {
    await api('/api/account', { method: 'PUT', body: { name: value('name'), phone: value('phone'), username: value('username'), currentPassword: value('current'), newPassword: value('new'), profile: pickedProfile('account') } });
    document.getElementById('account-dialog').close();
    await loadApp();
    toast(value('new') ? 'Pronto. Use a nova senha na próxima vez que entrar.' : 'Dados atualizados.');
  } catch (error) { toast(error.message); }
}

function copyScale() {
  const lines = eventsForMonth().map(event => [`*${formatDate(event.date, { weekday: 'short', day: '2-digit', month: '2-digit' })} · ${event.time} · ${event.name}*`, ...functionsOf(event.departmentId).map(item => `${item.name}: ${lookupPerson(event.assignments?.[item.id])?.name || 'a definir'}`)].join('\n'));
  copyText([`Escala de ${departmentName(appState.departmentId)} — ${monthLabel(appState.month)}`, ...lines].join('\n\n'), 'Escala copiada. É só colar no WhatsApp.');
}

function renderEvents() {
  const list = document.getElementById('event-list');
  if (!list) return;
  const today = localDate();
  const events = [...appState.data.events].sort((a, b) => Number(a.date < today) - Number(b.date < today) || a.date.localeCompare(b.date));
  list.innerHTML = events.map(event => `<article class="event-row"><div class="event-date-badge"><strong>${String(parseDate(event.date).getDate()).padStart(2, '0')}</strong><small>${formatDate(event.date, { month: 'short' }).replace('.', '')}</small></div><div class="event-row-copy"><strong>${esc(event.name)}</strong><small>${formatDate(event.date, { weekday: 'long', day: 'numeric', month: 'long' })} · ${esc(event.time)} · ${esc(departmentName(event.departmentId))}</small></div><div class="event-row-actions">${isManager(event.departmentId) ? `<button class="small-action" data-edit-event="${esc(event.id)}">Editar</button><button class="small-action danger" data-delete-event="${esc(event.id)}">Excluir</button>` : ''}</div></article>`).join('');
  document.getElementById('event-empty').classList.toggle('visible', !events.length);
  list.querySelectorAll('[data-edit-event]').forEach(button => button.addEventListener('click', () => openEventDialog(appState.data.events.find(event => event.id === button.dataset.editEvent))));
  list.querySelectorAll('[data-delete-event]').forEach(button => button.addEventListener('click', () => deleteEvent(button.dataset.deleteEvent)));
}

function renderAvailability() {
  const board = document.getElementById('availability-board');
  const requests = [...appState.data.availability].sort((a, b) => a.date.localeCompare(b.date));
  board.innerHTML = requests.map(item => `<article class="availability-row">${avatar(item.user)}<div class="availability-info"><strong>${esc(item.user.name)} · ${esc(item.user.organizations.join(', '))}</strong> ${rankTag(item.user.role)}<small>${formatDate(item.date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</small>${item.note ? `<div class="availability-note">${esc(item.note)}</div>` : ''}</div><span class="status-pill ${item.status === 'resolved' ? 'done' : ''}">${item.status === 'resolved' ? 'Ciente' : 'Pendente'}</span>${item.canResolve && item.status === 'pending' ? `<button class="small-action" data-resolve="${esc(item.id)}">Marcar como visto</button>` : ''}<button class="small-action danger" data-cancel-availability="${esc(item.id)}">Cancelar aviso</button></article>`).join('');
  document.getElementById('availability-empty').classList.toggle('visible', !requests.length && !appState.data.swaps.length);
  document.getElementById('availability-board').querySelectorAll('[data-resolve]').forEach(button => button.addEventListener('click', async () => {
    try { await api(`/api/availability/${button.dataset.resolve}`, { method: 'PATCH' }); await loadApp(); toast('Aviso marcado como visto. A pessoa continua fora das sugestões nessa data.'); }
    catch (error) { toast(error.message); }
  }));
  board.querySelectorAll('[data-cancel-availability]').forEach(button => button.addEventListener('click', async () => {
    if (!confirm('Cancelar este aviso? A pessoa volta a ficar disponível nessa data.')) return;
    try { await api(`/api/availability/${button.dataset.cancelAvailability}`, { method: 'DELETE' }); await loadApp(); toast('Aviso cancelado.'); }
    catch (error) { toast(error.message); }
  }));
  const pending = requests.filter(item => item.status === 'pending').slice(0, 3);
  document.getElementById('availability-preview').innerHTML = pending.length ? pending.map(item => `<div class="availability-mini">${avatar(item.user, 'mini-avatar')}<div><strong>${esc(item.user.name)}</strong><small>${formatDate(item.date, { day: 'numeric', month: 'short' })} · precisa de ajuste</small></div></div>`).join('') : '<div class="availability-none">Nenhum aviso pendente.</div>';
}

function nextDay(date, wantedDay) {
  const copy = new Date(date);
  const distance = (wantedDay - copy.getDay() + 7) % 7;
  if (distance === 0) return copy;
  copy.setDate(copy.getDate() + distance);
  return copy;
}

function renderReminders() {
  const user = currentUser();
  const today = localDate();
  const week = parseDate(today); week.setDate(week.getDate() + 7);
  const events = appState.data.events.filter(event => event.date >= today && parseDate(event.date) <= week && (isManager(event.departmentId) || rolesOf(event.departmentId).some(role => event.assignments?.[role] === user.id)))
    .sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time));
  document.getElementById('reminder-list').innerHTML = events.slice(0, 5).map(event => {
    const days = Math.round((parseDate(event.date) - parseDate(today)) / 86400000);
    const role = rolesOf(event.departmentId).find(item => event.assignments?.[item] === user.id);
    return `<div class="reminder-item"><strong>${days === 0 ? 'Hoje' : days === 1 ? 'Amanhã' : `Em ${days} dias`}${role ? ' · você está na escala' : ''}</strong><small>${esc(eventLabel(event))} · ${esc(role ? `${fullRoleName(role, event.departmentId)} · ` : '')}${esc(departmentName(event.departmentId))}</small></div>`;
  }).join('') || '<div class="reminder-empty">Nada nos próximos 7 dias.</div>';
}

function openReminders() {
  const current = appState.data.reminders;
  const hours = Array.from({ length: 16 }, (_, index) => [index + 7, `${index + 7}h`]);
  const fill = (key, options) => { document.querySelector(`#reminders-form [name="${key}"]`).innerHTML = options.map(([value, label]) => `<option value="${value}" ${value === current[key] ? 'selected' : ''}>${label}</option>`).join(''); };
  fill('earlyDays', [[0, 'Não avisar'], ...[3, 4, 5, 6, 7].map(days => [days, `${days} dias antes`])]);
  fill('earlyHour', hours);
  fill('eveHour', [[0, 'Não avisar'], ...hours.map(([value, label]) => [value, `Às ${label}`])]);
  fill('hoursBefore', [[0, 'Não avisar'], ...[1, 2, 3, 4, 5, 6].map(count => [count, `${count} ${count === 1 ? 'hora' : 'horas'} antes`])]);
  document.getElementById('reminders-off').hidden = pushActive;
  syncReminderHour();
  document.getElementById('reminders-dialog').showModal();
}
function syncReminderHour() {
  const form = document.getElementById('reminders-form');
  form.elements.earlyHour.disabled = form.elements.earlyDays.value === '0';
}
async function saveReminders(event) {
  event.preventDefault();
  const fields = event.target.elements;
  const body = Object.fromEntries(['earlyDays', 'earlyHour', 'eveHour', 'hoursBefore'].map(key => [key, Number(fields[key].value)]));
  try {
    appState.data.reminders = await api('/api/reminders', { method: 'PUT', body });
    document.getElementById('reminders-dialog').close();
    toast('Horários dos lembretes salvos.');
  } catch (error) { toast(error.message); }
}

function switchView(view) {
  appState.view = view;
  render();
  window.scrollTo(0, 0);
}

function openEventDialog(event = null) {
  const departments = appState.data.departments.filter(item => isManager(item.id));
  if (!departments.length) return;
  appState.editingEventId = event?.id || null;
  const form = document.getElementById('event-form');
  document.getElementById('event-dialog-title').textContent = event ? 'Editar evento' : 'Novo evento';
  document.getElementById('event-name').value = event?.name || '';
  document.getElementById('event-date').value = event?.date || `${appState.month}-01`;
  document.getElementById('event-time').value = event?.time || '18:30';
  const department = document.getElementById('event-department');
  department.innerHTML = departments.map(item => `<option value="${esc(item.id)}">${esc(item.name)}</option>`).join('');
  department.value = event?.departmentId || (isManager() ? appState.departmentId : departments[0].id);
  document.getElementById('save-event').textContent = event ? 'Salvar alterações' : 'Cadastrar evento';
  document.getElementById('event-dialog').showModal();
}

function openAvailabilityDialog() {
  const people = isManager() ? usersForDepartment() : [];
  if (!people.some(person => person.id === currentUser().id)) people.unshift(currentUser());
  const select = document.getElementById('unavailable-person');
  select.innerHTML = people.map(person => `<option value="${esc(person.id)}">${esc(person.name)}</option>`).join('');
  select.value = currentUser().id;
  select.disabled = !isManager();
  const dateInput = document.getElementById('unavailable-date');
  dateInput.min = localDate();
  dateInput.value = '';
  document.getElementById('unavailable-note').value = '';
  document.getElementById('unavailable-dialog').showModal();
}

async function deleteEvent(id) {
  const event = appState.data.events.find(item => item.id === id);
  if (!event || !confirm(`Excluir “${event.name}” e as atribuições desse evento?`)) return;
  try { await api(`/api/events/${id}`, { method: 'DELETE' }); await loadApp(); toast('Evento excluído.'); }
  catch (error) { toast(error.message); }
}

function openSundays() {
  if (!isManager()) { toast(`Você não administra ${departmentName(appState.departmentId)}. Troque a organização na tela Escala.`); return; }
  const [year, month] = appState.month.split('-').map(Number);
  const events = [];
  for (let day = 1; day <= new Date(year, month, 0).getDate(); day++) {
    const date = new Date(year, month - 1, day, 12);
    const iso = localDate(date);
    if (date.getDay() === 0 && !appState.data.events.some(event => event.departmentId === appState.departmentId && event.date === iso && /culto|natal/i.test(event.name))) events.push(iso);
  }
  if (!events.length) { toast('Os cultos de domingo deste mês já estão cadastrados.'); return; }
  const create = async () => {
    for (const date of events) await api('/api/events', { method: 'POST', body: { name: 'Culto de domingo', date, time: '18:30', departmentId: appState.departmentId } });
    await loadApp();
    toast(`${events.length} culto${events.length === 1 ? '' : 's'} de domingo cadastrado${events.length === 1 ? '' : 's'}.`);
  };
  create().catch(error => toast(error.message));
}

async function suggestScale() {
  const hasAssignments = eventsForMonth().some(event => rolesOf(event.departmentId).some(role => event.assignments?.[role]));
  if (hasAssignments && !confirm('Gerar uma nova sugestão vai substituir os nomes atuais deste mês. Deseja continuar?')) return;
  try {
    const result = await api(`/api/scales/${appState.month}/${appState.departmentId}/suggest`, { method: 'POST' });
    await loadApp();
    toast(`${result.assigned} vaga${result.assigned === 1 ? '' : 's'} sugerida${result.assigned === 1 ? '' : 's'}${result.open ? ` · ${result.open} sem pessoa habilitada ou disponível` : ''}.`);
  } catch (error) { toast(error.message); }
}

async function publishScale() {
  if (!confirm(`Publicar a escala de ${monthLabel(appState.month)} para ${departmentName(appState.departmentId)}?`)) return;
  try { await api(`/api/scales/${appState.month}/${appState.departmentId}/publish`, { method: 'POST' }); await loadApp(); toast('Escala publicada. A equipe já pode ver.'); }
  catch (error) { toast(error.message); }
}

async function updateResponsible(userId) {
  if (!userId) return;
  try { await api(`/api/scales/${appState.month}/${appState.departmentId}/responsible`, { method: 'PUT', body: { userId } }); await loadApp(); toast('Responsável atualizado.'); }
  catch (error) { toast(error.message); }
}

document.getElementById('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('[type="submit"]');
  button.disabled = true;
  try {
    await api('/api/login', { method: 'POST', body: { username: document.getElementById('login-username').value, password: document.getElementById('login-password').value } });
    const weakPassword = document.getElementById('login-password').value.length < 8;
    await loadApp();
    promptMissingData(weakPassword);
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
});

resetProfileForm('signup');
document.getElementById('signup-form').addEventListener('submit', async event => {
  event.preventDefault();
  const value = name => document.getElementById(`signup-${name}`).value;
  const button = event.currentTarget.querySelector('[type="submit"]');
  button.disabled = true;
  try {
    await api('/api/signup', { method: 'POST', body: { invite: appState.invite?.token, name: value('name'), phone: value('phone'), username: value('username'), password: value('password'), skills: pickedSkills(event.target), profile: pickedProfile('signup') } });
    clearInviteFromUrl();
    event.target.reset();
    await loadApp();
    toast('Conta criada. Boas-vindas à equipe!');
    showGuideOnce();
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
});

document.getElementById('open-login').addEventListener('click', () => { appState.joinTarget = appState.invite?.department.id || ''; clearInviteFromUrl(); startSession(); });
document.getElementById('person-form').addEventListener('submit', savePerson);
document.getElementById('swap-form').addEventListener('submit', saveSwap);
document.getElementById('reminders-form').addEventListener('submit', saveReminders);
document.querySelector('#reminders-form [name="earlyDays"]').addEventListener('change', syncReminderHour);
document.querySelectorAll('[data-open-reminders]').forEach(button => button.addEventListener('click', () => { button.closest('dialog')?.close(); openReminders(); }));
document.getElementById('my-schedule-list').addEventListener('click', event => {
  const button = event.target.closest('[data-ask-swap]');
  if (button) openSwapDialog(...button.dataset.askSwap.split('|'));
});
document.getElementById('person-department').addEventListener('change', () => renderPersonSkills([]));
document.getElementById('person-remove').addEventListener('click', () => setPersonActive(appState.editingPersonId, false));
document.getElementById('add-person-button').addEventListener('click', () => openPersonDialog());
document.getElementById('invite-button').addEventListener('click', openInviteDialog);
document.getElementById('invite-form').addEventListener('submit', createInvite);
document.getElementById('invite-department').addEventListener('change', renderInviteRoles);
document.getElementById('invite-role').addEventListener('change', event => {
  const uses = document.getElementById('invite-uses');
  uses.disabled = event.target.value !== 'member';
  if (uses.disabled) uses.value = 'one';
});
document.getElementById('add-organization-button').addEventListener('click', () => openOrganizationDialog());
document.querySelectorAll('[data-new-organization]').forEach(button => button.addEventListener('click', () => openOrganizationDialog(null, button.dataset.newOrganization)));
document.getElementById('organization-form').addEventListener('submit', saveOrganization);
document.getElementById('add-function-button').addEventListener('click', () => addFunctionRow().querySelector('input').focus());
document.getElementById('account-form').addEventListener('submit', saveAccount);
document.getElementById('join-form').addEventListener('submit', requestMembership);
document.getElementById('join-department').addEventListener('change', renderJoinSkills);
document.getElementById('photo-remove').addEventListener('click', () => savePhoto('').catch(error => toast(error.message)));
document.getElementById('photo-choose').addEventListener('click', () => document.getElementById('photo-file').click());
document.getElementById('photo-file').addEventListener('change', async event => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  let image;
  try { image = await photoFromFile(file); } catch { toast('Não foi possível abrir essa imagem. Escolha uma foto JPG ou PNG.'); return; }
  savePhoto(image).catch(error => toast(error.message));
});
document.getElementById('team-groups').addEventListener('click', event => {
  const button = event.target.closest('[data-person-card]');
  if (button) openPersonCard(lookupRow(button.dataset.personCard));
});
document.querySelectorAll('[data-open-account]').forEach(button => button.addEventListener('click', openAccountDialog));
document.getElementById('copy-scale-button').addEventListener('click', copyScale);
document.querySelectorAll('.nav-item[data-view]').forEach(button => button.addEventListener('click', () => switchView(button.dataset.view)));
document.querySelectorAll('[data-open-view]').forEach(button => button.addEventListener('click', () => switchView(button.dataset.openView)));
async function logout() { clearTimeout(appState.conflictTimer); appState.conflictTimer = null; appState.pendingConflict = null; try { await disablePush(); } catch {} try { await api('/api/logout', { method: 'POST' }); } catch {} appState.data = null; appState.departmentId = ''; appState.view = 'schedule'; showAuth('login'); }
document.getElementById('logout-button').addEventListener('click', logout);
document.getElementById('account-logout').addEventListener('click', logout);
document.getElementById('help-button').addEventListener('click', () => document.getElementById('help-dialog').showModal());
document.getElementById('calendar-day-close').addEventListener('click', closeCalendarDay);
document.getElementById('calendar-day-dialog').addEventListener('close', () => { appState.calendarDate = null; });
document.getElementById('calendar-toggle').addEventListener('click', () => { appState.calendarMode = 'calendar'; renderSchedule(); });
document.getElementById('list-toggle').addEventListener('click', () => { appState.calendarMode = 'list'; renderSchedule(); });
document.getElementById('conflict-ok').addEventListener('click', closeConflictAndWait);
document.getElementById('conflict-go').addEventListener('click', goToConflict);
document.getElementById('conflict-dialog').addEventListener('cancel', event => { event.preventDefault(); closeConflictAndWait(); });
document.getElementById('add-event-shortcut').addEventListener('click', () => openEventDialog());
document.getElementById('add-event-button').addEventListener('click', () => openEventDialog());
document.getElementById('empty-add-event').addEventListener('click', () => openEventDialog());
document.getElementById('event-add-empty').addEventListener('click', () => openEventDialog());
document.getElementById('add-sundays-button').addEventListener('click', openSundays);
document.getElementById('suggest-button').addEventListener('click', suggestScale);
document.getElementById('publish-button').addEventListener('click', publishScale);
document.getElementById('report-unavailable').addEventListener('click', openAvailabilityDialog);
document.getElementById('availability-add-empty').addEventListener('click', openAvailabilityDialog);
document.getElementById('month-select').addEventListener('change', event => { if (event.target.value) { appState.month = event.target.value; render(); } });
document.getElementById('department-select').addEventListener('change', event => { appState.departmentId = event.target.value; render(); });
document.getElementById('responsible-select').addEventListener('change', event => updateResponsible(event.target.value));
document.getElementById('prev-month').addEventListener('click', () => { const [year, month] = appState.month.split('-').map(Number); appState.month = `${new Date(year, month - 2, 1).getFullYear()}-${String(new Date(year, month - 2, 1).getMonth() + 1).padStart(2, '0')}`; render(); });
document.getElementById('next-month').addEventListener('click', () => { const [year, month] = appState.month.split('-').map(Number); appState.month = `${new Date(year, month, 1).getFullYear()}-${String(new Date(year, month, 1).getMonth() + 1).padStart(2, '0')}`; render(); });
document.querySelectorAll('[data-close-dialog]').forEach(button => button.addEventListener('click', () => document.getElementById(button.dataset.closeDialog).close()));

document.getElementById('event-form').addEventListener('submit', async event => {
  event.preventDefault();
  const body = { name: document.getElementById('event-name').value.trim(), date: document.getElementById('event-date').value, time: document.getElementById('event-time').value, departmentId: document.getElementById('event-department').value };
  const editing = appState.editingEventId;
  try {
    if (editing) await api(`/api/events/${editing}`, { method: 'PUT', body });
    else await api('/api/events', { method: 'POST', body });
    document.getElementById('event-dialog').close();
    await loadApp();
    switchView('schedule');
    toast(editing ? 'Evento atualizado.' : 'Evento cadastrado.');
  } catch (error) { toast(error.message); }
});

document.getElementById('unavailable-form').addEventListener('submit', async event => {
  event.preventDefault();
  const body = { userId: document.getElementById('unavailable-person').value, date: document.getElementById('unavailable-date').value, note: document.getElementById('unavailable-note').value.trim() };
  try {
    await api('/api/availability', { method: 'POST', body });
    document.getElementById('unavailable-dialog').close();
    await loadApp();
    switchView('availability');
    toast('Aviso registrado para a liderança.');
  } catch (error) { toast(error.message); }
});

const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const installedApp = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let installPrompt = null;
let pushActive = false;
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').then(syncPush).catch(() => {});
window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); installPrompt = event; renderGuide(); });
window.addEventListener('appinstalled', () => { installPrompt = null; toast('App instalado. Abra a Escala pelo novo ícone.'); renderGuide(); });

async function currentSubscription() { return pushSupported ? (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription() : null; }
async function syncPush() {
  try { pushActive = Boolean(await currentSubscription()) && Notification.permission === 'granted'; } catch { pushActive = false; }
  document.getElementById('alert-toggle').classList.toggle('on', pushActive);
  document.getElementById('alert-toggle').setAttribute('aria-checked', String(pushActive));
  document.getElementById('enable-notifications').textContent = pushActive ? 'Desativar notificações' : 'Ativar notificações';
  renderGuide();
}
async function enablePush() {
  if (!pushSupported) { openGuide(); return; }
  try {
    if (await Notification.requestPermission() !== 'granted') { toast('As notificações estão bloqueadas. Libere nas configurações do navegador ou do celular.'); return; }
    const key = Uint8Array.from(atob(appState.data.pushKey.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
    const subscription = await currentSubscription() || await (await navigator.serviceWorker.ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await api('/api/push', { method: 'PUT', body: subscription.toJSON() });
    toast('Notificações ativadas neste aparelho.');
  } catch (error) { toast(error.status ? error.message : 'Este navegador não conseguiu ativar as notificações. Tente pelo Chrome, Edge ou Safari.'); }
  await syncPush();
}
async function disablePush() {
  const subscription = await currentSubscription();
  if (subscription) {
    await api('/api/push', { method: 'DELETE', body: { endpoint: subscription.endpoint } });
    await subscription.unsubscribe();
  }
  await syncPush();
}
async function toggleAlerts() {
  if (!pushActive) { await enablePush(); return; }
  try { await disablePush(); toast('Notificações desativadas neste aparelho.'); } catch (error) { toast(error.message); }
}
document.getElementById('enable-notifications').addEventListener('click', toggleAlerts);
document.getElementById('alert-toggle').addEventListener('click', toggleAlerts);

const GUIDE_STEPS = {
  iphone: ['Abra este site no <b>Safari</b>.', 'Toque no botão <b>Compartilhar</b> (o quadrado com a seta para cima).', 'Escolha <b>Adicionar à Tela de Início</b> e toque em <b>Adicionar</b>.', 'Abra a <b>Escala pelo novo ícone</b> e entre com seu login.', 'Dentro do app, toque em <b>Ativar notificações</b> e em <b>Permitir</b>.'],
  android: ['Abra este site no <b>Chrome</b>.', 'Toque nos <b>três pontinhos</b>, no canto de cima.', 'Escolha <b>Instalar app</b> ou <b>Adicionar à tela inicial</b> e confirme.', 'Abra a <b>Escala pelo novo ícone</b>.', 'Toque em <b>Ativar notificações</b> e em <b>Permitir</b>.'],
  windows: ['Abra este site no <b>Chrome</b> ou no <b>Edge</b>.', 'Clique no ícone de <b>instalar</b>, no fim da barra de endereço. No Edge, também fica em <b>⋯ → Aplicativos</b>.', 'Clique em <b>Instalar</b>. A Escala abre em uma janela própria.', 'Clique em <b>Ativar notificações</b> e em <b>Permitir</b>.'],
};
function detectDevice() {
  if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)) return 'iphone';
  return /Android/.test(navigator.userAgent) ? 'android' : 'windows';
}
let guideDevice = detectDevice();
function renderGuide() {
  document.querySelectorAll('[data-guide-device]').forEach(button => button.classList.toggle('active', button.dataset.guideDevice === guideDevice));
  document.getElementById('guide-steps').innerHTML = GUIDE_STEPS[guideDevice].map(step => `<li>${step}</li>`).join('');
  document.getElementById('guide-iphone-note').hidden = guideDevice !== 'iphone';
  const here = guideDevice === detectDevice();
  document.getElementById('guide-instructions').hidden = here && installedApp;
  document.getElementById('guide-install').hidden = !here || !installPrompt;
  const button = document.getElementById('guide-push');
  button.hidden = !here || !pushSupported;
  button.disabled = pushActive;
  button.textContent = pushActive ? 'Notificações ativadas' : 'Ativar notificações';
  document.getElementById('guide-close').textContent = pushActive ? 'Concluir' : 'Fazer depois';
}
function openGuide() {
  guideDevice = detectDevice();
  renderGuide();
  const dialog = document.getElementById('guide-dialog');
  if (!dialog.open) dialog.showModal();
}
// Aparece uma vez por aparelho. No iPhone, o app instalado conta como outro aparelho e mostra só a parte das notificações.
function showGuideOnce() {
  if (!appState.data || document.querySelector('dialog[open]') || localStorage.getItem('escala-guia') || (installedApp && pushActive)) return;
  openGuide();
}
document.querySelectorAll('[data-guide-device]').forEach(button => button.addEventListener('click', () => { guideDevice = button.dataset.guideDevice; renderGuide(); }));
document.getElementById('guide-dialog').addEventListener('close', () => localStorage.setItem('escala-guia', '1'));
document.getElementById('account-dialog').addEventListener('close', () => setTimeout(showGuideOnce, 0));
document.getElementById('guide-push').addEventListener('click', enablePush);
document.getElementById('guide-install').addEventListener('click', async () => { const prompt = installPrompt; installPrompt = null; await prompt?.prompt(); renderGuide(); });
document.querySelectorAll('[data-open-guide]').forEach(button => button.addEventListener('click', () => { button.closest('dialog')?.close(); openGuide(); }));
syncPush();

const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelectorAll('[data-theme-toggle]').forEach(button => {
    button.innerHTML = icon(theme === 'dark' ? 'sun' : 'moon');
    button.title = theme === 'dark' ? 'Usar modo claro' : 'Usar modo noturno';
    button.setAttribute('aria-label', button.title);
  });
}
document.querySelectorAll('[data-theme-toggle]').forEach(button => button.addEventListener('click', () => {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  localStorage.setItem('escala-tema', theme);
  applyTheme(theme);
}));
// Sem escolha feita, acompanha o aparelho.
systemDark.addEventListener('change', () => { if (!localStorage.getItem('escala-tema')) applyTheme(systemDark.matches ? 'dark' : 'light'); });
applyTheme(document.documentElement.dataset.theme);

document.querySelectorAll('.password-toggle').forEach(button => button.addEventListener('click', () => {
  const input = button.previousElementSibling;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  button.innerHTML = icon(show ? 'eye-off' : 'eye');
  button.title = show ? 'Esconder senha' : 'Mostrar senha';
  button.setAttribute('aria-label', button.title);
}));

updateServiceVerse();
scheduleVerseUpdate();

async function startSession() {
  try { await loadApp(); promptMissingData(); }
  catch (error) {
    showAuth('login');
    if (error.status !== 401) toast(error.status ? error.message : 'Não foi possível conectar ao servidor. Verifique sua internet e atualize a página.');
  }
}
function start() {
  const token = inviteTokenFromUrl();
  if (token) openInvite(token); else startSession();
}
window.addEventListener('hashchange', () => { if (inviteTokenFromUrl()) start(); });
start();

// Só busca novidades com a tela visível: uma aba esquecida aberta manteria o banco ligado o mês inteiro.
function refreshApp() {
  if (document.getElementById('app-shell').hidden) return;
  if (document.hidden) return;
  loadApp().catch(() => setConnected(false));
}
setInterval(refreshApp, 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - (appState.loadedAt || 0) > 30000) refreshApp(); });
