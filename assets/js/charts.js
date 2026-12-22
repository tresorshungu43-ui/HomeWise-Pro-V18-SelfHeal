/* ==========================================================================
   HOMEWISE — MOTEUR GRAPHIQUE & ANALYTIQUE V15 (assets/js/charts.js)
   ========================================================================== */

(function (global) {
    'use strict';

    function escapeHtml(str) {
        return String(str || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function renderPerformanceChart(acc, rhythm, convertFn) {
        const ref = acc.settings.currency;
        const rate = acc.settings.rate;
        const money = value => Number(value || 0).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + (ref === 'USD' ? ' $' : ' FC');
        const setText = (id, value) => {
            const element = document.getElementById(id);
            if (element) element.textContent = value;
        };
        const expenses = (Array.isArray(acc.entries) ? acc.entries : []).filter(entry =>
            entry.periodId === acc.activePeriodId &&
            (entry.type === 'depense' || entry.type === 'imprevu')
        );
        const currentDay = Math.max(1, Math.floor(Number(acc.simDay) || 1));
        const firstDay = Math.max(1, currentDay - 6);
        const days = Array.from({ length: currentDay - firstDay + 1 }, (_, index) => firstDay + index);
        const amountInRef = entry => convertFn(Number(entry.amount) || 0, entry.currency || ref, ref, entry.rateApplied || rate);
        const dailySpent = days.map(day => expenses.reduce((sum, entry) =>
            Number(entry.day) === day ? sum + amountInRef(entry) : sum, 0
        ));
        let runningSpent = expenses.reduce((sum, entry) =>
            Number(entry.day) < firstDay ? sum + amountInRef(entry) : sum, 0
        );
        const spentSeries = dailySpent.map(value => {
            runningSpent += value;
            return runningSpent;
        });
        const anchor = Math.max(0, Number(rhythm.anchor) || 0);
        const availableSeries = spentSeries.map(value => Math.max(0, anchor - value));
        const currentReserve = Math.max(0, Number(acc.matelas?.balance) || 0);
        const reserveSeries = days.map(day => {
            let balance = currentReserve;
            (acc.matelas?.history || []).forEach(item => {
                const amount = convertFn(Number(item.amount) || 0, item.currency || ref, ref, rate);
                if (Number(item.day) > day) balance += item.kind === 'draw' ? amount : -amount;
            });
            return Math.max(0, balance);
        });

        const renderSparkline = (id, values, color) => {
            const svg = document.getElementById(id);
            if (!svg) return;
            svg.replaceChildren();
            const width = 180;
            const height = 48;
            const pad = 5;
            const min = Math.min(...values);
            const max = Math.max(...values);
            const spread = max - min || Math.max(Math.abs(max) * 0.15, 1);
            const points = values.map((value, index) => {
                const x = pad + (values.length === 1 ? (width - 2 * pad) / 2 : index * (width - 2 * pad) / (values.length - 1));
                const y = height - pad - ((value - min) / spread) * (height - 2 * pad);
                return x.toFixed(1) + ',' + y.toFixed(1);
            });
            const polygon = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
            polygon.setAttribute('points', pad + ',' + (height - pad) + ' ' + points.join(' ') + ' ' + (width - pad) + ',' + (height - pad));
            polygon.setAttribute('fill', color);
            polygon.setAttribute('fill-opacity', '0.16');
            const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
            line.setAttribute('points', points.join(' '));
            line.setAttribute('fill', 'none');
            line.setAttribute('stroke', color);
            line.setAttribute('stroke-width', '2.5');
            line.setAttribute('stroke-linecap', 'round');
            line.setAttribute('stroke-linejoin', 'round');
            svg.append(polygon, line);
        };
        const safeSeries = values => values.length ? values : [0, 0];
        const percentageLeft = anchor > 0 ? Math.max(0, Math.min(100, Math.round((rhythm.available / anchor) * 100))) : 100;
        const spentRatio = anchor > 0 ? Math.max(0, Math.round((rhythm.spent / anchor) * 100)) : 0;
        const spentCount = expenses.length;
        setText('perf-kpi-budget', money(anchor));
        setText('perf-kpi-spent', money(rhythm.spent));
        setText('perf-kpi-available', money(rhythm.available));
        setText('perf-kpi-reserve', money(currentReserve));
        setText('perf-kpi-budget-note', 'Rep\u00e8re de la p\u00e9riode active');
        setText('perf-kpi-spent-note', spentCount + ' op\u00e9ration' + (spentCount === 1 ? '' : 's') + ' enregistr\u00e9e' + (spentCount === 1 ? '' : 's'));
        setText('perf-kpi-available-note', percentageLeft + '% du budget restant');
        setText('perf-kpi-reserve-note', 'Objectif : ' + money(acc.matelas?.target || 0));
        renderSparkline('perf-spark-budget', safeSeries(days.map(() => anchor)), '#497da8');
        renderSparkline('perf-spark-spent', safeSeries(spentSeries), '#d97762');
        renderSparkline('perf-spark-available', safeSeries(availableSeries), '#55a98f');
        renderSparkline('perf-spark-reserve', safeSeries(reserveSeries), '#7b70c8');

        const pill = document.getElementById('perf-delta-pill');
        if (pill) {
            pill.textContent = percentageLeft + '% disponible';
            pill.style.background = percentageLeft > 40 ? 'var(--mint-card)' : percentageLeft > 15 ? 'var(--peach-card)' : 'var(--danger-soft)';
            pill.style.color = percentageLeft > 40 ? 'var(--accent)' : percentageLeft > 15 ? 'var(--warning)' : 'var(--danger)';
        }
        setText('perf-consumption-rate', spentRatio + '%');
        setText('perf-daily-average', money(rhythm.spent / currentDay));
        setText('perf-days-elapsed', String(currentDay));
        const consumptionBar = document.getElementById('perf-consumption-bar');
        if (consumptionBar) {
            consumptionBar.style.width = Math.min(100, spentRatio) + '%';
            consumptionBar.style.background = spentRatio > 90 ? 'var(--danger)' : spentRatio > 70 ? 'var(--warning)' : 'var(--accent)';
        }

        const channels = [
            { name: 'M-Pesa', color: '#0f8b78' },
            { name: 'Airtel Money', color: '#d56d62' },
            { name: 'Esp\u00e8ces', color: '#7b70c8' }
        ];
        const normalizeChannel = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const balanceForChannel = name => {
            const match = Object.entries(acc.channelBalances || {}).find(([key]) => normalizeChannel(key) === normalizeChannel(name));
            return Math.max(0, Number(match?.[1]) || 0);
        };
        const balances = channels.map(item => balanceForChannel(item.name));
        const totalBalance = balances.reduce((sum, value) => sum + value, 0);
        let offset = 0;
        const segments = channels.map((item, index) => {
            const share = totalBalance > 0 ? balances[index] / totalBalance * 100 : 0;
            const segment = item.color + ' ' + offset.toFixed(2) + '% ' + (offset + share).toFixed(2) + '%';
            offset += share;
            return segment;
        });
        const donut = document.getElementById('perf-channel-donut');
        if (donut) donut.style.background = totalBalance > 0
            ? 'conic-gradient(' + segments.join(', ') + ')'
            : 'conic-gradient(var(--border-strong) 0 100%)';
        const legend = document.getElementById('perf-channel-legend');
        const channelRows = document.getElementById('perf-channel-rows');
        if (legend) legend.innerHTML = channels.map((item, index) =>
            '<li><span class="performance-legend-name"><i style="--legend-color:' + item.color + '"></i>' + escapeHtml(item.name) +
            '</span><strong>' + money(balances[index]) + '</strong></li>'
        ).join('');
        if (channelRows) channelRows.innerHTML = channels.map((item, index) => {
            const channelExpenses = expenses.filter(entry => normalizeChannel(entry.channel) === normalizeChannel(item.name));
            const totalSpent = channelExpenses.reduce((sum, entry) => sum + amountInRef(entry), 0);
            return '<tr><th scope="row"><span class="performance-table-dot" style="--legend-color:' + item.color + '"></span>' + escapeHtml(item.name) +
                '</th><td>' + money(balances[index]) + '</td><td>' + money(totalSpent) + '</td><td>' + channelExpenses.length + '</td></tr>';
        }).join('');

        const recentRows = document.getElementById('perf-recent-rows');
        if (recentRows) {
            const recent = expenses.slice().sort((left, right) => Number(right.day || 0) - Number(left.day || 0)).slice(0, 6);
            recentRows.innerHTML = recent.length ? recent.map(entry =>
                '<tr><td>J' + escapeHtml(entry.day) + '</td><td>' + escapeHtml(entry.motif || entry.category || (entry.type === 'imprevu' ? 'Imprevu' : 'Depense')) +
                '</td><td>' + escapeHtml(entry.channel || '-') + '</td><td>' + money(amountInRef(entry)) + '</td></tr>'
            ).join('') : '<tr><td colspan="4" class="performance-empty">Aucune d\u00e9pense enregistr\u00e9e sur cette p\u00e9riode.</td></tr>';
        }
    }

    function renderChannelsAndCategories(acc, channelsList, convertFn, formatMoneyFn) {
        const ref = acc.settings.currency;
        const rate = acc.settings.rate;

        const container = document.getElementById('channels-breakdown-list');
        if (container) {
            container.innerHTML = '';
            const totalCh = Math.max(channelsList.reduce((sum, ch) => sum + (Number(acc.channelBalances[ch]) || 0), 0), 0.01);
            const palettes = [
                { bg: 'var(--mint-card)', fg: '#0F766E' },
                { bg: 'var(--lavender-card)', fg: '#5B21B6' },
                { bg: 'var(--peach-card)', fg: '#92400E' }
            ];
            channelsList.forEach((ch, idx) => {
                const bal = Number(acc.channelBalances[ch]) || 0;
                const pct = Math.min(100, Math.round((bal / totalCh) * 100));
                const pal = palettes[idx % palettes.length];
                const row = document.createElement('div');
                row.className = 'v15-item-row';
                row.innerHTML = `
                    <div style="display:flex; align-items:center; gap:10px; min-width:0; flex:1;">
                        <div class="v15-icon-box" style="background:${pal.bg}; color:${pal.fg};">${escapeHtml(ch.slice(0, 2).toUpperCase())}</div>
                        <div style="min-width:0; flex:1;">
                            <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                                <strong style="font-size:12px;">${escapeHtml(ch)}</strong>
                                <span style="font-size:11px; font-weight:700; color:${pal.fg};">${pct}%</span>
                            </div>
                            <div class="progress-track" style="height:5px; margin-top:5px;">
                                <div class="progress-fill" style="width:${pct}%; background:${pal.fg};"></div>
                            </div>
                        </div>
                    </div>
                    <strong style="font-size:12.5px; flex-shrink:0;">${formatMoneyFn(bal, ref)}</strong>
                `;
                container.appendChild(row);
            });
        }

        const catContainer = document.getElementById('categories-breakdown-list');
        if (catContainer) {
            catContainer.innerHTML = '';
            const mapCat = {};
            let totalSpent = 0;
            for (const e of acc.entries) {
                if (e.periodId === acc.activePeriodId && (e.type === 'depense' || e.type === 'imprevu')) {
                    const amt = convertFn(e.amount || 0, e.currency || ref, ref, e.rateApplied || rate);
                    const key = (e.category || 'Autres').trim();
                    mapCat[key] = (mapCat[key] || 0) + amt;
                    totalSpent += amt;
                }
            }
            const sorted = Object.entries(mapCat).sort((a, b) => b[1] - a[1]);
            if (!sorted.length) {
                catContainer.innerHTML = '<p class="card-caption" style="font-style:italic;">Aucune dépense catégorisée sur cette période.</p>';
                return;
            }
            sorted.forEach(([cat, val]) => {
                const pct = totalSpent > 0 ? Math.min(100, Math.round((val / totalSpent) * 100)) : 0;
                const row = document.createElement('div');
                row.className = 'v15-item-row';
                row.innerHTML = `
                    <div style="min-width:0; flex:1;">
                        <div style="display:flex; justify-content:space-between; align-items:center; gap:6px;">
                            <strong style="font-size:12px; text-transform:capitalize;">${escapeHtml(cat)}</strong>
                            <span style="font-size:11px; color:var(--text-muted);">${pct}% • <strong>${formatMoneyFn(val, ref)}</strong></span>
                        </div>
                        <div class="progress-track" style="height:5px; margin-top:5px;">
                            <div class="progress-fill" style="width:${pct}%; background:#1B365D;"></div>
                        </div>
                    </div>
                `;
                catContainer.appendChild(row);
            });
        }
    }

    global.HomeWiseCharts = {
        renderPerformanceChart,
        renderChannelsAndCategories
    };
})(window);
