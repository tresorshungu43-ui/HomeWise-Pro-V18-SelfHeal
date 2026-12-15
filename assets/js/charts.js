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
        const maxVal = Math.max(
            rhythm.anchor,
            rhythm.available,
            rhythm.spent,
            Number(acc.matelas.balance) || 0,
            1
        );

        const days = [1, 2, 3, 4, 5, 6, 7];
        const xStart = 18;
        const xEnd = 342;
        const yTop = 20;
        const yBottom = 126;

        const getX = (idx) => xStart + ((xEnd - xStart) * idx) / (days.length - 1);
        const getY = (val) => yBottom - Math.max(0, Math.min(1, val / maxVal)) * (yBottom - yTop);

        const availSeries = days.map((d, idx) => {
            if (d <= acc.simDay) {
                return Math.max(0, rhythm.anchor - rhythm.spent * ((idx + 1) / Math.max(1, acc.simDay)));
            }
            const dailyRem = rhythm.available / Math.max(1, rhythm.daysLeft);
            return Math.max(0, rhythm.available - dailyRem * (d - acc.simDay));
        });

        const spentSeries = days.map((d) => {
            let daySpent = 0;
            for (const e of acc.entries) {
                if (e.periodId === acc.activePeriodId && (e.type === 'depense' || e.type === 'imprevu') && Number(e.day) <= d) {
                    daySpent += convertFn(e.amount || 0, e.currency || ref, ref, e.rateApplied || rate);
                }
            }
            return d <= acc.simDay ? Math.max(daySpent, rhythm.spent * (d / Math.max(1, acc.simDay))) : rhythm.spent;
        });

        const reserveVal = Number(acc.matelas.balance) || 0;
        const reserveSeries = days.map((_, idx) => Math.max(0, reserveVal * (0.94 + 0.06 * Math.sin(idx * 0.9))));

        const buildSmoothPath = (series) => {
            const pts = series.map((val, idx) => [getX(idx), getY(val)]);
            let d = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
            for (let i = 0; i < pts.length - 1; i++) {
                const [x0, y0] = pts[i];
                const [x1, y1] = pts[i + 1];
                const cx = ((x0 + x1) / 2).toFixed(1);
                d += ` C ${cx} ${y0.toFixed(1)}, ${cx} ${y1.toFixed(1)}, ${x1.toFixed(1)} ${y1.toFixed(1)}`;
            }
            return d;
        };

        const availPath = buildSmoothPath(availSeries);
        const spentPath = buildSmoothPath(spentSeries);
        const reservePath = buildSmoothPath(reserveSeries);
        const areaPath = availPath ? `${availPath} L ${xEnd.toFixed(1)} ${yBottom} L ${xStart.toFixed(1)} ${yBottom} Z` : '';

        const elAvail = document.getElementById('perf-avail-path');
        const elSpent = document.getElementById('perf-spent-path');
        const elRes = document.getElementById('perf-reserve-path');
        const elArea = document.getElementById('perf-area-path');
        if (elAvail) elAvail.setAttribute('d', availPath);
        if (elSpent) elSpent.setAttribute('d', spentPath);
        if (elRes) elRes.setAttribute('d', reservePath);
        if (elArea) elArea.setAttribute('d', areaPath);

        const ptsGroup = document.getElementById('perf-points-group');
        if (ptsGroup) {
            ptsGroup.innerHTML = '';
            availSeries.forEach((val, idx) => {
                const isCurrent = (idx + 1) === acc.simDay;
                const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
                circle.setAttribute('cx', getX(idx).toFixed(1));
                circle.setAttribute('cy', getY(val).toFixed(1));
                circle.setAttribute('r', isCurrent ? '4.8' : '3.2');
                circle.setAttribute('fill', isCurrent ? '#1B365D' : '#0F766E');
                circle.setAttribute('stroke', '#FFFFFF');
                circle.setAttribute('stroke-width', '1.6');
                ptsGroup.appendChild(circle);
            });
        }

        const ratioLeft = rhythm.anchor > 0 ? Math.max(0, Math.round((rhythm.available / rhythm.anchor) * 100)) : 100;
        const pill = document.getElementById('perf-delta-pill');
        if (pill) {
            pill.textContent = `${ratioLeft}% disponible`;
            pill.style.background = ratioLeft > 40 ? 'var(--mint-card)' : ratioLeft > 15 ? 'var(--peach-card)' : 'var(--danger-soft)';
            pill.style.color = ratioLeft > 40 ? '#0F766E' : ratioLeft > 15 ? '#92400E' : '#991B1B';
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
