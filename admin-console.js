(function () {
  'use strict';

  const TOKEN_KEY = 'homewise_admin_session';
  const state = { token: '', admin: null, role: '' };
  const byId = (id) => document.getElementById(id);

  function setMessage(element, message, isError = false) {
    if (!element) return;
    element.textContent = message || '';
    element.classList.toggle('error', Boolean(isError));
  }

  async function request(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    const response = await fetch(window.HomeWiseApi.resolve(path), {
      method: options.method || 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: 'no-store'
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && state.token) logout('Session expirée. Reconnecte-toi.');
    if (!response.ok) throw new Error(data.error || `Requête refusée (${response.status}).`);
    return data;
  }

  function cell(row, value) {
    const element = document.createElement('td');
    element.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
    row.appendChild(element);
    return element;
  }

  function actionButton(label, action, id, style = 'subtle') {
    const button = document.createElement('button');
    button.className = `button ${style}`;
    button.type = 'button';
    button.textContent = label;
    button.dataset.action = action;
    button.dataset.id = id;
    return button;
  }

  function formatDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('fr-FR');
  }

  function logout(message = '') {
    state.token = '';
    state.admin = null;
    state.role = '';
    sessionStorage.removeItem(TOKEN_KEY);
    byId('console-view').classList.add('hidden');
    byId('login-view').classList.remove('hidden');
    byId('admin-login-form').reset();
    setMessage(byId('login-message'), message, Boolean(message));
  }

  function showSection(target) {
    document.querySelectorAll('.panel-section').forEach((section) => section.classList.toggle('hidden', section.id !== target));
    document.querySelectorAll('.nav-button').forEach((button) => button.classList.toggle('active', button.dataset.target === target));
    const active = document.querySelector(`.nav-button[data-target="${target}"]`);
    if (active) byId('page-title').textContent = active.textContent;
  }

  async function loadOverview() {
    const [overview, security] = await Promise.all([
      request('/api/v1/admin/overview'),
      request('/api/v1/admin/security/summary')
    ]);
    const data = overview.overview || {};
    byId('metric-users').textContent = data.total_users ?? '0';
    byId('metric-academic').textContent = data.pending_academic ?? '0';
    byId('metric-prime').textContent = data.pending_prime ?? '0';
    byId('metric-audit').textContent = data.audit_events_24h ?? '0';
    byId('security-blocks').textContent = security.activeBlocks ?? '0';
    byId('security-signals').textContent = security.signalsSinceStart ?? '0';
    const categories = Object.entries(security.byCategory || {}).map(([key, value]) => `${key}: ${value}`).join(' · ');
    byId('security-summary').textContent = categories || 'Aucun signal de sécurité enregistré dans la fenêtre récente.';
  }

  async function loadStudents() {
    const filter = byId('student-status-filter').value;
    const data = await request(`/api/v1/admin/students${filter ? `?status=${encodeURIComponent(filter)}` : ''}`);
    const body = byId('students-body');
    body.replaceChildren();
    for (const student of data.students || []) {
      const row = document.createElement('tr');
      cell(row, `${student.name}\n${student.contact}`);
      cell(row, student.matricule);
      cell(row, student.university);
      cell(row, student.academic_status);
      cell(row, formatDate(student.created_at));
      const actions = document.createElement('td');
      const wrap = document.createElement('div');
      wrap.className = 'row-actions';
      if (['owner', 'reviewer'].includes(state.role)) {
        if (student.academic_status !== 'verifie') wrap.appendChild(actionButton('Valider', 'academic-verify', student.id, 'good'));
        if (student.academic_status !== 'a_renouveler') wrap.appendChild(actionButton('Renouveler', 'academic-renew', student.id));
      }
      actions.appendChild(wrap);
      row.appendChild(actions);
      body.appendChild(row);
    }
    byId('students-empty').classList.toggle('hidden', Boolean((data.students || []).length));
  }

  async function loadPayments() {
    const data = await request('/api/v1/admin/pro-requests');
    const body = byId('payments-body');
    body.replaceChildren();
    for (const item of data.requests || []) {
      const row = document.createElement('tr');
      cell(row, `${item.name}\n${item.contact}`);
      cell(row, item.matricule);
      cell(row, item.provider);
      cell(row, item.transaction_reference);
      cell(row, formatDate(item.created_at));
      const actions = document.createElement('td');
      const wrap = document.createElement('div');
      wrap.className = 'row-actions';
      if (['owner', 'reviewer'].includes(state.role)) {
        wrap.appendChild(actionButton('Approuver', 'payment-approve', item.id, 'good'));
        wrap.appendChild(actionButton('Refuser', 'payment-reject', item.id, 'bad'));
      } else {
        cell(actions, 'Lecture seule');
      }
      actions.appendChild(wrap);
      row.appendChild(actions);
      body.appendChild(row);
    }
    byId('payments-empty').classList.toggle('hidden', Boolean((data.requests || []).length));
  }

  async function loadMerit() {
    const data = await request('/api/v1/admin/prime-merit/eligible');
    const body = byId('merit-body');
    body.replaceChildren();
    for (const student of data.eligibleStudents || []) {
      const row = document.createElement('tr');
      cell(row, `${student.name}\n${student.contact}`);
      cell(row, student.matricule);
      cell(row, student.points);
      cell(row, student.active_days_30d);
      const actions = document.createElement('td');
      if (['owner', 'reviewer'].includes(state.role)) actions.appendChild(actionButton('Approuver Prime', 'merit-approve', student.id, 'good'));
      else actions.textContent = 'Éligible · lecture seule';
      row.appendChild(actions);
      body.appendChild(row);
    }
    byId('merit-empty').classList.toggle('hidden', Boolean((data.eligibleStudents || []).length));
  }

  async function loadAudit() {
    const data = await request('/api/v1/admin/audit');
    const body = byId('audit-body');
    body.replaceChildren();
    for (const event of data.events || []) {
      const row = document.createElement('tr');
      cell(row, formatDate(event.created_at));
      cell(row, event.username);
      cell(row, event.role);
      cell(row, event.action);
      cell(row, `${event.target_type}${event.target_id ? ` · ${event.target_id}` : ''}`);
      body.appendChild(row);
    }
  }

  async function loadAdmins() {
    if (state.role !== 'owner') return;
    const data = await request('/api/v1/admin/users');
    const body = byId('admins-body');
    body.replaceChildren();
    for (const admin of data.admins || []) {
      const row = document.createElement('tr');
      cell(row, admin.username);
      cell(row, admin.role);
      cell(row, admin.is_active ? 'Actif' : 'Désactivé');
      cell(row, formatDate(admin.created_at));
      const action = document.createElement('td');
      if (admin.is_active && admin.id !== state.admin?.id) action.appendChild(actionButton('Désactiver', 'admin-deactivate', admin.id, 'bad'));
      row.appendChild(action);
      body.appendChild(row);
    }
  }

  async function refreshAll() {
    setMessage(byId('global-message'), 'Actualisation des données…');
    const results = await Promise.allSettled([loadOverview(), loadStudents(), loadPayments(), loadMerit(), loadAudit(), loadAdmins()]);
    const rejected = results.find((result) => result.status === 'rejected');
    setMessage(byId('global-message'), rejected ? rejected.reason.message : 'Données actualisées.');
  }

  function showConsole(admin) {
    state.admin = admin;
    state.role = admin.role;
    byId('login-view').classList.add('hidden');
    byId('console-view').classList.remove('hidden');
    byId('admin-identity').textContent = admin.username;
    byId('admin-role').textContent = admin.role;
    document.querySelectorAll('.owner-only').forEach((element) => element.classList.toggle('hidden', admin.role !== 'owner'));
    document.querySelectorAll('.row-actions').forEach((element) => element.classList.toggle('hidden', admin.role === 'support'));
    showSection('overview-panel');
    refreshAll();
  }

  byId('admin-login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setMessage(byId('login-message'), 'Vérification…');
    try {
      const data = await request('/api/v1/admin/login', {
        method: 'POST',
        body: { username: form.get('username'), password: form.get('password'), totpCode: form.get('totpCode') }
      });
      state.token = data.token;
      state.admin = data.admin;
      state.role = data.admin.role;
      sessionStorage.setItem(TOKEN_KEY, data.token);
      event.currentTarget.reset();
      showConsole(data.admin);
    } catch (error) {
      setMessage(byId('login-message'), error.message, true);
    }
  });

  document.querySelectorAll('.nav-button').forEach((button) => button.addEventListener('click', () => showSection(button.dataset.target)));
  byId('logout-button').addEventListener('click', async () => {
    try { await request('/api/v1/admin/logout', { method: 'POST', body: {} }); } catch (_) {}
    logout();
  });
  document.querySelectorAll('[data-refresh]').forEach((button) => button.addEventListener('click', refreshAll));
  byId('student-status-filter').addEventListener('change', () => loadStudents().catch((error) => setMessage(byId('global-message'), error.message, true)));

  document.addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    button.disabled = true;
    try {
      const { action, id } = button.dataset;
      if (action.startsWith('academic-')) {
        const status = action === 'academic-verify' ? 'verifie' : 'a_renouveler';
        await request(`/api/v1/admin/students/${id}/academic-status`, { method: 'POST', body: { status } });
      } else if (action.startsWith('payment-')) {
        const status = action === 'payment-approve' ? 'approved' : 'rejected';
        const note = window.prompt('Note de révision (facultative) :', '') || '';
        await request(`/api/v1/admin/pro-requests/${id}/review`, { method: 'POST', body: { status, note } });
      } else if (action === 'merit-approve') {
        if (!window.confirm('Approuver Prime au mérite pour ce compte ?')) return;
        await request(`/api/v1/admin/prime-merit/${id}/approve`, { method: 'POST', body: {} });
      } else if (action === 'admin-deactivate') {
        if (!window.confirm('Désactiver ce compte administrateur ?')) return;
        await request(`/api/v1/admin/users/${id}/deactivate`, { method: 'POST', body: {} });
      }
      setMessage(byId('global-message'), 'Décision enregistrée dans le journal d’audit.');
      await refreshAll();
    } catch (error) {
      setMessage(byId('global-message'), error.message, true);
    } finally {
      button.disabled = false;
    }
  });

  byId('admin-create-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget).entries());
    try {
      const data = await request('/api/v1/admin/users', { method: 'POST', body: values });
      const setup = byId('admin-setup-secret');
      setup.replaceChildren();
      const notice = document.createElement('p');
      notice.textContent = 'Secret MFA affiché une seule fois. Ajoute-le maintenant à une application authenticator.';
      const secret = document.createElement('code');
      secret.textContent = `Clé TOTP : ${data.totpSecret}`;
      const uri = document.createElement('code');
      uri.textContent = `URI authenticator : ${data.otpauthUri}`;
      setup.append(notice, secret, uri);
      setup.classList.remove('hidden');
      event.currentTarget.reset();
      await loadAdmins();
    } catch (error) {
      setMessage(byId('global-message'), error.message, true);
    }
  });

  const cachedToken = sessionStorage.getItem(TOKEN_KEY);
  if (cachedToken) {
    state.token = cachedToken;
    request('/api/v1/admin/session').then((data) => {
      state.admin = data.admin;
      showConsole(state.admin);
    }).catch(() => logout());
  }
})();
