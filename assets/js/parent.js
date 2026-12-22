(function () {
    'use strict';

    const message = document.getElementById('parent-message');
    const report = document.getElementById('parent-report');
    const token = new URLSearchParams(window.location.search).get('token') || '';

    function formatMoney(value, currency) {
        const amount = Number(value) || 0;
        return currency === 'CDF'
            ? `${Math.round(amount).toLocaleString('fr-FR')} FC`
            : `${amount.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;
    }

    function showFailure(text) {
        message.textContent = text;
    }

    async function loadSnapshot() {
        if (!/^[a-f0-9]{64}$/i.test(token)) {
            showFailure('Ce lien de suivi est invalide ou incomplet.');
            return;
        }
        try {
            const endpoint = `/api/v1/parent-shares/${encodeURIComponent(token)}`;
            const response = await fetch(window.HomeWiseApi ? window.HomeWiseApi.resolve(endpoint) : endpoint, {
                cache: 'no-store'
            });
            const result = await response.json();
            if (!response.ok) {
                showFailure(result.error || 'Ce lien de suivi est invalide ou expiré.');
                return;
            }
            const snapshot = result.snapshot;
            document.getElementById('parent-student').textContent = snapshot.student;
            document.getElementById('parent-school').textContent = `${snapshot.university} · ${snapshot.academicYear}`;
            document.getElementById('parent-available').textContent = formatMoney(snapshot.weeklyAvailable, snapshot.currency);
            document.getElementById('parent-spent').textContent = formatMoney(snapshot.spent, snapshot.currency);
            document.getElementById('parent-rhythm').textContent = `${snapshot.rhythmStatus} · ${snapshot.daysLeft} jour(s) restant(s)`;
            document.getElementById('parent-generated').textContent = `Instantané du ${new Date(snapshot.generatedAt).toLocaleString('fr-FR')}.`;
            const entries = document.getElementById('parent-entries');
            for (const entry of snapshot.recentEntries || []) {
                const row = document.createElement('div');
                row.className = 'list-row';
                const label = document.createElement('span');
                label.textContent = entry.label;
                const amount = document.createElement('strong');
                amount.textContent = formatMoney(entry.amount, entry.currency);
                row.append(label, amount);
                entries.appendChild(row);
            }
            message.textContent = 'Données en lecture seule. Pour voir les changements récents, demandez un nouveau lien à l’étudiant.';
            report.classList.remove('hidden');
        } catch (_) {
            showFailure('Le service de suivi est temporairement indisponible. Réessaie plus tard.');
        }
    }

    loadSnapshot();
})();
