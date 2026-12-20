(function () {
    'use strict';

    const Auth = window.HomeWiseCloudAuth;
    const Storage = window.HomeWiseStorage;
    const LOCAL_STORAGE_KEY = 'homewise_full_prototype_v17';
    const PAGE_SIZE = 100;
    let config;
    let nextCursor = null;
    let loadedCount = 0;
    let students = [];
    let selectedRecordId = null;
    let resetReady = false;

    const byId = (id) => document.getElementById(id);
    const notice = byId('dashboard-notice');
    const noticeText = notice.querySelector('p');
    const tableBody = byId('students-table-body');

    function setNotice(message, tone) {
        noticeText.textContent = message;
        notice.classList.toggle('notice-error', tone === 'error');
    }

    function setOperationStatus(id, message, tone) {
        const status = byId(id);
        status.textContent = message;
        status.className = `status-badge ${tone}`;
    }

    function setConnected(connected) {
        byId('connection-status').lastChild.textContent = connected ? ' PROPRIÉTAIRE CONNECTÉ' : ' AUTHENTIFICATION REQUISE';
        byId('owner-login').classList.toggle('hidden', connected);
        byId('owner-logout').classList.toggle('hidden', !connected);
        byId('btn-refresh-data').disabled = !connected;
        byId('btn-import-local').disabled = !connected;
        byId('btn-export-report').disabled = !connected;
        byId('btn-load-more').disabled = !connected || !nextCursor;
        byId('student-search').disabled = !connected;
        byId('accounts-caption').textContent = connected
            ? 'La recherche porte sur les comptes déjà chargés; chargez la suite pour élargir.'
            : 'Connectez-vous pour charger les comptes.';
        byId('analysis-status').textContent = connected ? 'Données privées' : 'Données protégées';
        byId('security-status').textContent = connected ? 'Session propriétaire vérifiée' : 'Authentification MFA requise';
        setOperationStatus('operation-api-status', connected ? 'Vérification…' : 'Non connecté', 'neutral');
        setOperationStatus('operation-sync-status', connected ? 'Chargement…' : 'Non connecté', 'neutral');
        setOperationStatus('operation-backup-status', connected ? 'Vérification…' : 'Non vérifié', 'neutral');
        setOperationStatus('operation-logs-status', connected ? 'Vérification…' : 'Non connecté', 'neutral');
    }

    function clearPrivateData() {
        students = [];
        nextCursor = null;
        loadedCount = 0;
        selectedRecordId = null;
        tableBody.replaceChildren();
        const row = tableBody.insertRow();
        const cell = row.insertCell();
        cell.colSpan = 8;
        cell.className = 'empty-table';
        cell.textContent = 'Connectez-vous pour charger les comptes.';
        byId('accounts-count').textContent = '0 résultat';
        byId('btn-load-more').disabled = true;
        byId('student-search').value = '';
        byId('btn-delete-student-data').disabled = true;
        byId('metric-accounts').textContent = '—';
        byId('metric-entries').textContent = '—';
        byId('metric-balances').textContent = '—';
        byId('metric-pending').textContent = '—';
        byId('metric-verified').textContent = '—';
        renderChart('activity-chart', {}, 'Aucune donnée à représenter');
        renderChart('type-chart', {}, 'Aucune répartition disponible');
        byId('recent-sync-list').replaceChildren();
        byId('pending-sync-list').replaceChildren();
        const recentPlaceholder = document.createElement('p');
        recentPlaceholder.className = 'activity-empty';
        recentPlaceholder.textContent = 'Connectez-vous pour charger les mises à jour.';
        byId('recent-sync-list').append(recentPlaceholder);
        const pendingPlaceholder = document.createElement('p');
        pendingPlaceholder.className = 'activity-empty';
        pendingPlaceholder.textContent = 'Connectez-vous pour consulter la file.';
        byId('pending-sync-list').append(pendingPlaceholder);
        byId('student-details-title').textContent = 'Détails';
        byId('student-details-meta').textContent = '';
        byId('student-details-entries').replaceChildren();
        if (byId('student-details-dialog').open) byId('student-details-dialog').close();
        byId('metric-accounts-foot').textContent = 'Connectez-vous pour charger les données';
        byId('page-footer').firstChild.textContent = 'Aucune donnée chargée ';
        setConnected(false);
    }

    function formatNumber(value) {
        return new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 2 }).format(Number(value) || 0);
    }

    function formatDate(value) {
        if (!value) return '—';
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('fr-FR', {
            dateStyle: 'medium',
            timeStyle: 'short'
        }).format(date);
    }

    function renderChart(id, values, emptyMessage) {
        const chart = byId(id);
        chart.replaceChildren();
        const pairs = Object.entries(values || {})
            .map(([label, count]) => [label, Number(count)])
            .filter(([, count]) => Number.isFinite(count) && count > 0)
            .sort((left, right) => left[0].localeCompare(right[0], 'fr', { numeric: true }))
            .slice(-12);
        if (!pairs.length) {
            chart.setAttribute('aria-label', emptyMessage);
            const empty = document.createElement('span');
            empty.className = 'chart-empty';
            empty.textContent = emptyMessage;
            chart.append(empty);
            return;
        }
        const maximum = Math.max(...pairs.map(([, count]) => count));
        chart.setAttribute('aria-label', pairs.map(([label, count]) => `${label}: ${formatNumber(count)}`).join(', '));
        for (const [label, count] of pairs) {
            const row = document.createElement('div');
            row.className = 'chart-bar-row';
            const name = document.createElement('span');
            name.className = 'chart-bar-label';
            name.textContent = label;
            const track = document.createElement('span');
            track.className = 'chart-bar-track';
            const fill = document.createElement('span');
            fill.className = 'chart-bar-fill';
            fill.style.width = `${Math.max(3, count / maximum * 100)}%`;
            track.append(fill);
            const value = document.createElement('span');
            value.className = 'chart-bar-value';
            value.textContent = formatNumber(count);
            row.append(name, track, value);
            chart.append(row);
        }
    }

    async function apiRequest(path, options) {
        const token = await Auth.getIdToken('owner');
        if (!token) {
            clearPrivateData();
            throw new Error('Votre session propriétaire a expiré. Reconnectez-vous.');
        }
        const response = await fetch(`${config.apiBaseUrl}${path}`, {
            ...options,
            headers: {
                Authorization: `Bearer ${token}`,
                ...(options && options.body ? { 'Content-Type': 'application/json' } : {}),
                ...(options && options.headers ? options.headers : {})
            },
            cache: 'no-store',
            credentials: 'omit'
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
            if (response.status === 401 || response.status === 403) clearPrivateData();
            throw new Error(body.error || 'La requête sécurisée a échoué.');
        }
        return body;
    }

    function appendTextCell(row, value) {
        const cell = row.insertCell();
        cell.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
        return cell;
    }

    function renderStudent(student) {
        const row = tableBody.insertRow();
        appendTextCell(row, student.matricule);
        const identity = row.insertCell();
        const name = document.createElement('strong');
        name.textContent = student.name || 'Étudiant';
        identity.append(name, document.createElement('br'));
        const contact = document.createElement('small');
        contact.textContent = student.contact || '—';
        identity.append(contact);
        appendTextCell(row, student.university);
        appendTextCell(row, student.verificationStatus);
        appendTextCell(row, `${formatNumber(student.balance)} ${student.currency || 'USD'}`);
        appendTextCell(row, student.entryCount);
        appendTextCell(row, formatDate(student.updatedAt));
        const actions = row.insertCell();
        const details = document.createElement('button');
        details.type = 'button';
        details.className = 'button button-secondary';
        details.dataset.recordId = student.recordId;
        details.textContent = 'Détails';
        details.addEventListener('click', () => showStudentDetails(student.recordId));
        actions.append(details);
    }

    function renderStudents() {
        const query = byId('student-search').value.trim().toLocaleLowerCase('fr-FR');
        const filtered = students.filter((student) => !query || [
            student.matricule,
            student.name,
            student.contact,
            student.university,
            student.verificationStatus
        ].some((value) => String(value || '').toLocaleLowerCase('fr-FR').includes(query)));

        tableBody.replaceChildren();
        if (!filtered.length) {
            const row = tableBody.insertRow();
            const cell = row.insertCell();
            cell.colSpan = 8;
            cell.className = 'empty-table';
            cell.textContent = students.length
                ? 'Aucun compte chargé ne correspond à la recherche.'
                : 'Aucun compte synchronisé. Importez les données de cet appareil ou attendez la synchronisation des étudiants.';
        } else {
            for (const student of filtered) renderStudent(student);
        }
        byId('accounts-count').textContent = query
            ? `${formatNumber(filtered.length)} résultat(s) sur ${formatNumber(loadedCount)} compte(s) chargé(s)`
            : `${formatNumber(loadedCount)} compte${loadedCount === 1 ? '' : 's'} chargé${loadedCount === 1 ? '' : 's'}`;
    }

    async function loadStudents(cursor) {
        const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (cursor) params.set('cursor', cursor);
        const result = await apiRequest(`/owner/students?${params.toString()}`);
        if (!cursor) {
            students = [];
            tableBody.replaceChildren();
        }
        for (const student of result.students || []) {
            students.push(student);
        }
        loadedCount = students.length;
        nextCursor = result.nextCursor || null;
        byId('btn-load-more').disabled = !nextCursor;
        renderStudents();
    }

    async function showStudentDetails(recordId) {
        try {
            const result = await apiRequest(`/owner/students/${encodeURIComponent(recordId)}`);
            const student = result.student;
            selectedRecordId = recordId;
            byId('btn-delete-student-data').disabled = false;
            byId('student-details-title').textContent = student.name || student.matricule || 'Compte étudiant';
            byId('student-details-meta').textContent = `${student.university || 'Établissement non indiqué'} · ${student.contact || 'Contact non indiqué'}`;
            const entriesBody = byId('student-details-entries');
            entriesBody.replaceChildren();
            const entries = Array.isArray(student.entries) ? student.entries : [];
            for (const entry of entries.slice(-500).reverse()) {
                const row = entriesBody.insertRow();
                appendTextCell(row, entry.day);
                appendTextCell(row, entry.type);
                appendTextCell(row, entry.category);
                appendTextCell(row, entry.motif);
                appendTextCell(row, entry.amount === null ? '—' : formatNumber(entry.amount));
                appendTextCell(row, entry.currency);
            }
            if (!entries.length) {
                const row = entriesBody.insertRow();
                const cell = row.insertCell();
                cell.colSpan = 6;
                cell.className = 'empty-table';
                cell.textContent = 'Aucune transaction dans ce compte.';
            }
            byId('student-details-dialog').showModal();
        } catch (error) {
            setNotice(error.message, 'error');
        }
    }

    function appendActivity(container, title, detail) {
        const item = document.createElement('div');
        item.className = 'activity-item';
        const heading = document.createElement('strong');
        heading.textContent = title;
        const description = document.createElement('small');
        description.textContent = detail;
        item.append(heading, description);
        container.append(item);
    }

    function renderActivity(summary) {
        const recentList = byId('recent-sync-list');
        recentList.replaceChildren();
        const recent = students
            .slice()
            .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')))
            .slice(0, 5);
        if (!recent.length) {
            const empty = document.createElement('p');
            empty.className = 'activity-empty';
            empty.textContent = 'Aucune mise à jour cloud enregistrée.';
            recentList.append(empty);
        } else {
            for (const student of recent) {
                const source = student.source === 'student-sync' ? 'Synchronisation étudiant' : 'Import propriétaire';
                appendActivity(recentList, student.name || student.matricule || 'Compte étudiant',
                    `${source} · ${formatDate(student.updatedAt)}`);
            }
        }

        const pendingList = byId('pending-sync-list');
        pendingList.replaceChildren();
        const pendingTotal = Number(summary.pendingSync) || 0;
        if (!pendingTotal) {
            const empty = document.createElement('p');
            empty.className = 'activity-empty';
            empty.textContent = 'Aucune opération en attente.';
            pendingList.append(empty);
            return;
        }
        const total = document.createElement('p');
        total.className = 'activity-total';
        total.textContent = `${formatNumber(pendingTotal)} opération(s) en attente sur l’ensemble des comptes.`;
        pendingList.append(total);
        const pendingAccounts = students.filter((student) => Number(student.pendingSyncCount) > 0).slice(0, 5);
        for (const student of pendingAccounts) {
            appendActivity(
                pendingList,
                student.name || student.matricule || 'Compte étudiant',
                `${formatNumber(student.pendingSyncCount)} opération(s) dans les comptes chargés`
            );
        }
        if (!pendingAccounts.length) {
            const note = document.createElement('p');
            note.className = 'activity-empty';
            note.textContent = 'Les comptes concernés ne figurent pas dans la page chargée.';
            pendingList.append(note);
        }
    }

    async function loadDashboard() {
        setNotice('Chargement sécurisé des données depuis AWS…');
        const [summary] = await Promise.all([
            apiRequest('/owner/summary'),
            loadStudents(null)
        ]);
        byId('metric-accounts').textContent = formatNumber(summary.accounts);
        byId('metric-entries').textContent = formatNumber(summary.entries);
        byId('metric-pending').textContent = formatNumber(summary.pendingSync);
        byId('metric-verified').textContent = formatNumber(summary.verifiedAccounts);
        const balances = Object.entries(summary.balanceByCurrency || {})
            .filter(([, amount]) => Number(amount) !== 0)
            .map(([currency, amount]) => `${formatNumber(amount)} ${currency}`);
        byId('metric-balances').textContent = balances.length ? balances.join(' · ') : '0';
        byId('metric-accounts-foot').textContent = `${formatNumber(summary.syncedAccounts)} synchronisé(s) · mise à jour ${formatDate(summary.lastUpdated)}`;
        renderChart('activity-chart', Object.fromEntries(
            Object.entries(summary.transactionsByDay || {}).map(([day, count]) => [`Jour ${day}`, count])
        ), 'Aucune activité enregistrée');
        const typeLabels = {
            a_venir: 'À venir',
            depense: 'Dépenses',
            epargne: 'Épargne',
            entree: 'Entrées',
            imprevu: 'Imprévus',
            note: 'Notes'
        };
        renderChart('type-chart', Object.fromEntries(
            Object.entries(summary.transactionsByType || {}).map(([type, count]) => [typeLabels[type] || type, count])
        ), 'Aucune transaction enregistrée');
        renderActivity(summary);
        setOperationStatus('operation-api-status', 'API disponible', 'positive');
        setOperationStatus(
            'operation-sync-status',
            summary.pendingSync ? `${formatNumber(summary.pendingSync)} en attente` : 'À jour',
            summary.pendingSync ? 'warning' : 'positive'
        );
        setOperationStatus('operation-backup-status', 'S3 versionné · DynamoDB PITR', 'positive');
        setOperationStatus('operation-logs-status', 'CloudWatch · 90 jours', 'positive');
        byId('page-footer').firstChild.textContent = `${formatNumber(summary.accounts)} compte(s) chargé(s) · `;
        setNotice('Données chargées depuis le service sécurisé. Les coordonnées et soldes ne sont visibles qu’après authentification propriétaire.');
    }

    function scrubLocalRoot(root) {
        if (!root || !root.accounts || typeof root.accounts !== 'object') {
            throw new Error('Aucun compte valide trouvé dans les données locales de cette application.');
        }
        const accounts = {};
        for (const [id, source] of Object.entries(root.accounts)) {
            const account = JSON.parse(JSON.stringify(source));
            for (const field of ['authSalt', 'passwordHash', 'pinHash', 'pinHint']) delete account[field];
            accounts[id] = account;
        }
        if (!Object.keys(accounts).length) throw new Error('Aucun compte local à importer.');
        return { root: { accounts } };
    }

    async function importLocalData() {
        const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
        if (!raw) throw new Error('Aucune sauvegarde de l’application trouvée dans ce navigateur.');
        const payload = scrubLocalRoot(JSON.parse(raw));
        const count = Object.keys(payload.root.accounts).length;
        const consent = window.confirm(
            `Importer ${count} compte(s) locaux vers AWS? Les données financières et coordonnées seront transférées et chiffrées sur le serveur. Les mots de passe et PIN ne seront pas envoyés.`
        );
        if (!consent) return;
        const result = await apiRequest('/owner/import-local', {
            method: 'POST',
            body: JSON.stringify(payload)
        });
        setNotice(`${result.importedAccounts} compte(s) importé(s) dans le stockage chiffré AWS.`);
        await loadDashboard();
    }

    async function deleteStudentData() {
        if (!selectedRecordId) return;
        const student = students.find((item) => item.recordId === selectedRecordId);
        const displayName = student && (student.name || student.matricule) || 'ce compte';
        if (!window.confirm(
            `Supprimer définitivement les données cloud de ${displayName} ? Toutes les versions sauvegardées seront supprimées. Les données locales ne seront pas modifiées.`
        )) return;

        const button = byId('btn-delete-student-data');
        const recordId = selectedRecordId;
        button.disabled = true;
        try {
            await apiRequest(`/owner/students/${encodeURIComponent(recordId)}`, { method: 'DELETE' });
            selectedRecordId = null;
            byId('student-details-dialog').close();
            students = students.filter((item) => item.recordId !== recordId);
            loadedCount = students.length;
            renderStudents();
            setNotice('Les données cloud et leurs anciennes versions ont été supprimées.');
            await refresh();
        } catch (error) {
            setNotice(error.message, 'error');
        } finally {
            button.disabled = !selectedRecordId;
        }
    }

    function csvCell(value) {
        let text = String(value ?? '');
        if (/^[=+\-@]/.test(text)) text = `'${text}`;
        return `"${text.replace(/"/g, '""')}"`;
    }

    async function exportAllStudents() {
        const allStudents = [];
        let cursor = null;
        do {
            const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
            if (cursor) params.set('cursor', cursor);
            const result = await apiRequest(`/owner/students?${params.toString()}`);
            allStudents.push(...(result.students || []));
            cursor = result.nextCursor || null;
        } while (cursor);
        const rows = [
            ['Matricule', 'Nom', 'Contact', 'Établissement', 'Statut', 'Solde', 'Devise', 'Transactions', 'Mise à jour'],
            ...allStudents.map((student) => [
                student.matricule,
                student.name,
                student.contact,
                student.university,
                student.verificationStatus,
                student.balance,
                student.currency,
                student.entryCount,
                student.updatedAt
            ])
        ];
        const csv = `\uFEFF${rows.map((row) => row.map(csvCell).join(';')).join('\r\n')}`;
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = `centre-commande-etudiants-${new Date().toISOString().slice(0, 10)}.csv`;
        link.click();
        URL.revokeObjectURL(url);
    }

    async function refresh() {
        try {
            await loadDashboard();
        } catch (error) {
            setNotice(error.message, 'error');
            if (/expired|sign in/i.test(error.message)) clearPrivateData();
        }
    }

    byId('owner-login').addEventListener('click', async () => {
        if (!resetReady) {
            setNotice('La remise à zéro locale doit se terminer avant la connexion.', 'error');
            return;
        }
        try {
            await Auth.startLogin('owner');
        } catch (error) {
            setNotice(error.message, 'error');
        }
    });
    byId('owner-logout').addEventListener('click', async () => {
        try {
            await Auth.signOut('owner');
        } catch (error) {
            clearPrivateData();
            setNotice(error.message, 'error');
        }
    });
    byId('btn-refresh-data').addEventListener('click', refresh);
    byId('btn-load-more').addEventListener('click', async () => {
        try {
            await loadStudents(nextCursor);
        } catch (error) {
            setNotice(error.message, 'error');
        }
    });
    byId('btn-import-local').addEventListener('click', async () => {
        try {
            await importLocalData();
        } catch (error) {
            setNotice(error.message, 'error');
        }
    });
    byId('btn-export-report').addEventListener('click', async () => {
        try {
            await exportAllStudents();
        } catch (error) {
            setNotice(error.message, 'error');
        }
    });
    byId('student-search').addEventListener('input', renderStudents);
    byId('btn-delete-student-data').addEventListener('click', deleteStudentData);
    byId('btn-close-details').addEventListener('click', () => byId('student-details-dialog').close());

    clearPrivateData();
    byId('owner-login').disabled = true;
    Storage.resetForRelease('homewise-fresh-start-2026-12-20')
        .then(() => {
            resetReady = true;
            byId('owner-login').disabled = false;
            return Auth.initialize('owner');
        })
        .then(async () => {
            config = await Auth.getConfig();
            const token = await Auth.getIdToken('owner');
            if (!token) {
                setNotice('Connectez-vous avec votre compte propriétaire et son code MFA pour consulter les données.');
                return;
            }
            setConnected(true);
            await refresh();
        })
        .catch((error) => {
            if (!resetReady) {
                setNotice(`${error.message} Fermez les autres onglets HomeWise puis rechargez pour terminer la remise à zéro.`, 'error');
                return;
            }
            const configMissing = /not configured|configuration is incomplete/i.test(error.message);
            setNotice(configMissing
                ? 'Centre en mode présentation : son authentification propriétaire et ses données cloud ne sont pas configurées.'
                : error.message,
            'error');
        });
})();
