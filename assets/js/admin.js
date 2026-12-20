(function () {
    'use strict';

    const form = document.getElementById('admin-auth-form');
    const keyInput = document.getElementById('admin-key');
    const message = document.getElementById('admin-message');
    const requests = document.getElementById('admin-requests');
    let adminKey = '';

    function setMessage(text) {
        message.textContent = text;
    }

    async function loadRequests() {
        setMessage('Chargement…');
        try {
            const response = await fetch('/api/v1/admin/pro-requests', {
                headers: { 'X-Admin-API-Key': adminKey },
                cache: 'no-store'
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Chargement des demandes impossible.');
            requests.replaceChildren();
            if (!result.requests.length) {
                setMessage('Aucune demande en attente.');
                return;
            }
            setMessage(`${result.requests.length} demande(s) à vérifier.`);
            for (const request of result.requests) {
                const card = document.createElement('section');
                card.className = 'soft-panel';
                const title = document.createElement('strong');
                title.textContent = `${request.name} · ${request.matricule || request.student_id}`;
                const details = document.createElement('p');
                details.className = 'card-caption';
                details.textContent = `${request.provider} · Référence ${request.transaction_reference} · ${new Date(request.created_at).toLocaleString('fr-FR')}`;
                const actions = document.createElement('div');
                actions.style.cssText = 'display:flex; gap:8px; padding-top:8px;';
                for (const decision of ['approved', 'rejected']) {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = decision === 'approved' ? 'btn btn-primary btn-sm' : 'btn btn-danger-outline btn-sm';
                    button.textContent = decision === 'approved' ? 'Valider Pro' : 'Refuser';
                    button.addEventListener('click', () => reviewRequest(request.id, decision));
                    actions.appendChild(button);
                }
                card.append(title, details, actions);
                requests.appendChild(card);
            }
        } catch (error) {
            requests.replaceChildren();
            setMessage(error.message);
        }
    }

    async function reviewRequest(id, status) {
        let note = '';
        if (status === 'rejected') {
            note = window.prompt('Motif du refus (facultatif) :') || '';
        }
        try {
            const response = await fetch(`/api/v1/admin/pro-requests/${encodeURIComponent(id)}/review`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Admin-API-Key': adminKey
                },
                body: JSON.stringify({ status, note })
            });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || 'Traitement de la demande impossible.');
            await loadRequests();
        } catch (error) {
            setMessage(error.message);
        }
    }

    form.addEventListener('submit', (event) => {
        event.preventDefault();
        adminKey = keyInput.value;
        keyInput.value = '';
        loadRequests();
    });
})();
