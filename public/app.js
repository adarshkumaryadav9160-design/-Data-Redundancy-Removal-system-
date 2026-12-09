const PRESETS = {
  unique: {
    external_id: 'CUST-4010',
    entity_type: 'customer',
    title: 'Elena Rostova',
    email: 'elena.rostova@helixdata.io',
    category: 'enterprise',
    amount: '750.00',
    content: 'Multi-region real-time telemetry warehouse subscription',
    metadata: '{"region":"eu-central-1","tier":"enterprise"}'
  },
  exact_dup: {
    external_id: '',
    entity_type: 'customer',
    title: '  ALICE CHEN  ',
    email: 'ALICE.CHEN@ACME-CLOUD.IO',
    category: 'Enterprise',
    amount: '499',
    content: 'Enterprise cloud storage account with multi-region replication enabled!',
    metadata: '{"region":"us-east-1","tier":"enterprise"}'
  },
  near_dup: {
    external_id: '',
    entity_type: 'customer',
    title: 'Alice Chen',
    email: 'alice.chen@acme-cloud.io',
    category: 'enterprise',
    amount: '499.00',
    content: 'Enterprise cloud storage account with multi region replication enabled',
    metadata: '{"region":"us-east-1","tier":"enterprise"}'
  },
  fp_email: {
    external_id: 'CUST-1099',
    entity_type: 'customer',
    title: 'Alice Chen',
    email: 'alice.chen.apac@acme-cloud.io',
    category: 'enterprise',
    amount: '499.00',
    content: 'Enterprise cloud storage account with multi-region replication enabled',
    metadata: '{"region":"ap-southeast-1","tier":"enterprise"}'
  },
  fp_node: {
    external_id: 'TEL-2009',
    entity_type: 'telemetry',
    title: 'CPU Utilization Spike Alert',
    email: '',
    category: 'infrastructure',
    amount: '94.2',
    content: 'High CPU utilization detected on worker-node-09 exceeding 92% threshold',
    metadata: '{"host":"worker-node-09","cluster":"prod-a"}'
  },
  conflict: {
    external_id: 'INV-3001',
    entity_type: 'transaction',
    title: 'Voided Account Adjustment',
    email: 'fraud@unknown.org',
    category: 'refund',
    amount: '9999.00',
    content: 'Completely unrelated mutated refund entry attempting ID hijack',
    metadata: '{}'
  },
  invalid: {
    external_id: '',
    entity_type: 'record',
    title: '',
    email: 'not-a-valid-email',
    category: '',
    amount: 'abc',
    content: '   ',
    metadata: '{}'
  }
};

let latestRecords = [];
let latestAuditLogs = [];

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(message, variant = 'ok') {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.className = `toast toast-${variant}`;
  clearTimeout(window.__toastTimer);
  window.__toastTimer = setTimeout(() => toast.classList.add('hidden'), 3600);
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function collectFormRecord() {
  let metadata = {};
  const metaRaw = document.getElementById('f-metadata').value.trim();
  if (metaRaw) {
    try {
      metadata = JSON.parse(metaRaw);
    } catch {
      throw new Error('Metadata must be valid JSON');
    }
  }
  const amountVal = document.getElementById('f-amount').value.trim();
  return {
    external_id: document.getElementById('f-external-id').value.trim() || undefined,
    entity_type: document.getElementById('f-entity-type').value,
    title: document.getElementById('f-title').value,
    email: document.getElementById('f-email').value.trim() || undefined,
    category: document.getElementById('f-category').value.trim() || undefined,
    amount: amountVal === '' ? undefined : amountVal,
    content: document.getElementById('f-content').value,
    metadata
  };
}

function highlightPipelineStages(result) {
  const steps = document.querySelectorAll('#pipeline-steps .p-step');
  steps.forEach((s) => s.classList.remove('active-stage', 'done-stage', 'blocked-stage'));

  const statusText = document.getElementById('pipeline-status-text');
  const cls = result.classification;

  if (cls === 'INVALID') {
    steps[0].classList.add('blocked-stage');
    statusText.textContent = 'Stopped at Stage 1: Schema validation failed';
    return;
  }

  steps[0].classList.add('done-stage');

  if (cls === 'CONFLICT_INVALID' || (cls === 'EXACT_REDUNDANT' && (!result.similarity || result.similarity.overall === 1))) {
    steps[1].classList.add('blocked-stage');
    statusText.textContent = `Stopped at Stage 2: ${cls}`;
    return;
  }

  steps[1].classList.add('done-stage');

  if (cls === 'UNIQUE') {
    steps[2].classList.add('done-stage');
    steps[3].classList.add('active-stage');
    statusText.textContent = 'Passed all 4 stages → Appended as UNIQUE';
    return;
  }

  steps[2].classList.add('done-stage');
  if (cls === 'FALSE_POSITIVE') {
    steps[3].classList.add('active-stage');
    statusText.textContent = 'Stage 4 disambiguated candidate alert → FALSE_POSITIVE cleared';
  } else {
    steps[3].classList.add('blocked-stage');
    statusText.textContent = `Stage 4 confirmed redundancy → ${cls} blocked`;
  }
}

function getBarColor(score, classification) {
  if (classification === 'FALSE_POSITIVE') return '#38bdf8';
  if (score >= 0.82) return '#f59e0b';
  if (score >= 0.62) return '#a78bfa';
  return '#22c55e';
}

function renderVerdict(result, dryRun) {
  highlightPipelineStages(result);

  const box = document.getElementById('verdict-box');
  box.classList.remove('hidden');

  const badge = document.getElementById('verdict-badge');
  badge.className = `badge badge-${result.classification}`;
  badge.textContent = result.classification;

  document.getElementById('verdict-action').textContent = dryRun ? `DRY-RUN (${result.action})` : result.action;
  const matched = result.matchedRecordId ? `Matched ID #${result.matchedRecordId} · ` : '';
  document.getElementById('verdict-meta').textContent = `${matched}Confidence ${Math.round((result.confidence || 0) * 100)}% · ${result.latencyMs} ms`;

  const reasonsEl = document.getElementById('verdict-reasons');
  reasonsEl.innerHTML = (result.reasons || []).map((r) => `<li>${esc(r)}</li>`).join('');

  const barsEl = document.getElementById('verdict-bars');
  if (result.similarity) {
    const items = [
      ['Overall Similarity', result.similarity.overall],
      ['Title Similarity', result.similarity.titleScore],
      ['Content Similarity', result.similarity.contentScore],
      ['Jaccard Token Overlap', result.similarity.jaccardScore]
    ];
    barsEl.innerHTML = items.map(([label, score]) => {
      const pct = Math.round((score || 0) * 100);
      const color = getBarColor(score || 0, result.classification);
      return `
        <div class="sim-item">
          <div>${esc(label)}: <strong>${pct}%</strong></div>
          <div class="sim-track"><div class="sim-fill" style="width:${pct}%;background:${color}"></div></div>
        </div>
      `;
    }).join('');
  } else {
    barsEl.innerHTML = '';
  }
}

function renderDistribution(pipelineMetrics) {
  const b = pipelineMetrics.breakdown || {};
  const total = pipelineMetrics.totalProcessed || 0;
  document.getElementById('dist-total-text').textContent = `${total} total processed`;

  const unique = b.UNIQUE || 0;
  const fp = b.FALSE_POSITIVE || 0;
  const exact = b.EXACT_REDUNDANT || 0;
  const near = b.NEAR_REDUNDANT || 0;
  const invalid = (b.CONFLICT_INVALID || 0) + (b.INVALID || 0);

  document.getElementById('leg-unique').textContent = unique;
  document.getElementById('leg-fp').textContent = fp;
  document.getElementById('leg-exact').textContent = exact;
  document.getElementById('leg-near').textContent = near;
  document.getElementById('leg-invalid').textContent = invalid;

  const bar = document.getElementById('dist-bar');
  if (!total) {
    bar.innerHTML = '<div class="dist-empty">No processed traffic yet</div>';
    return;
  }

  const segs = [
    ['seg-unique', unique, 'Unique'],
    ['seg-fp', fp, 'False Positive'],
    ['seg-exact', exact, 'Exact Redundant'],
    ['seg-near', near, 'Near Redundant'],
    ['seg-invalid', invalid, 'Invalid/Conflict']
  ].filter(([, count]) => count > 0);

  bar.innerHTML = segs
    .map(([cls, count, label]) => {
      const pct = ((count / total) * 100).toFixed(2);
      return `<div class="dist-seg ${cls}" style="width:${pct}%" title="${label}: ${count} (${pct}%)"></div>`;
    })
    .join('');
}

function openModal(title, kvPairs, jsonPayload) {
  document.getElementById('modal-title').textContent = title;
  const kvHtml = kvPairs
    .map(([k, v]) => `<div class="k">${esc(k)}</div><div>${v}</div>`)
    .join('');
  document.getElementById('modal-body').innerHTML = `
    <div class="modal-kv">${kvHtml}</div>
    <pre class="modal-pre">${esc(JSON.stringify(jsonPayload, null, 2))}</pre>
  `;
  document.getElementById('detail-modal').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('detail-modal').classList.add('hidden');
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options
  });
  const data = await res.json();
  if (!res.ok && res.status >= 500) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return { status: res.status, data };
}

async function refreshDashboard() {
  const search = document.getElementById('search-input').value.trim();
  const classFilter = document.getElementById('class-filter').value;

  const cloudQs = new URLSearchParams({ limit: '150' });
  if (search) cloudQs.set('search', search);
  if (classFilter === 'UNIQUE' || classFilter === 'FALSE_POSITIVE') {
    cloudQs.set('classification', classFilter);
  }

  const auditQs = new URLSearchParams({ limit: '150' });
  if (classFilter) auditQs.set('classification', classFilter);

  const [metricsRes, recordsRes, auditRes, legacyRes] = await Promise.all([
    api('/api/metrics'),
    api(`/api/records?${cloudQs.toString()}`),
    api(`/api/audit?${auditQs.toString()}`),
    api('/api/legacy')
  ]);

  const m = metricsRes.data;
  const c = m.cloudDatabase;
  const p = m.validationPipeline;

  const pill = document.getElementById('integrity-pill');
  pill.textContent = c.integrityVerified
    ? `Integrity Verified · 0 Duplicates · ${m.legacyStaging.pendingUncheckedCount} Legacy Pending`
    : 'Integrity Warning Detected';
  pill.className = `pill ${c.integrityVerified ? 'pill-ok' : 'pill-bad'}`;

  document.getElementById('kpi-stored').textContent = c.totalStoredRecords;
  document.getElementById('kpi-stored-sub').textContent = `${c.uniqueRecords} unique · ${c.falsePositiveClearedRecords} false positives cleared`;

  document.getElementById('kpi-blocked').textContent = p.totalRedundantBlocked;
  document.getElementById('kpi-blocked-sub').textContent = `${p.breakdown.EXACT_REDUNDANT} exact · ${p.breakdown.NEAR_REDUNDANT} near-redundant`;

  document.getElementById('kpi-fp').textContent = p.breakdown.FALSE_POSITIVE;
  document.getElementById('kpi-fp-sub').textContent = `${p.falsePositiveDisambiguationRatePct}% of candidate alerts safely appended`;

  document.getElementById('kpi-saved').textContent = formatBytes(p.bytesSaved);
  document.getElementById('kpi-saved-sub').textContent = `Redundancy prevented: ${p.redundancyPreventionRatePct}% · Avg ${p.avgValidationLatencyMs} ms`;

  renderDistribution(p);

  latestRecords = recordsRes.data.records || [];
  document.getElementById('tab-cloud-count').textContent = latestRecords.length;
  document.getElementById('cloud-tbody').innerHTML = latestRecords.length
    ? latestRecords.map((r, idx) => `
      <tr class="clickable-row" data-cloud-idx="${idx}">
        <td>#${r.id}</td>
        <td><span class="badge badge-${esc(r.classification)}">${esc(r.classification)}</span></td>
        <td>
          <strong>${esc(r.title)}</strong>
          <div class="muted">${esc(r.external_id || r.entity_type)}${r.email ? ` · ${esc(r.email)}` : ''}${r.amount !== null ? ` · $${r.amount}` : ''}</div>
        </td>
        <td>${esc(r.content)}</td>
        <td><code>${esc(r.content_hash.slice(0, 12))}…</code></td>
      </tr>
    `).join('')
    : '<tr><td colspan="5" class="muted">No verified records matching filter. Click "Run Sample Stream" or ingest an entry.</td></tr>';

  latestAuditLogs = auditRes.data.logs || [];
  document.getElementById('tab-audit-count').textContent = latestAuditLogs.length;
  document.getElementById('audit-tbody').innerHTML = latestAuditLogs.length
    ? latestAuditLogs.map((l, idx) => `
      <tr class="clickable-row" data-audit-idx="${idx}">
        <td><span class="badge badge-${esc(l.classification)}">${esc(l.classification)}</span></td>
        <td><span class="action-tag">${esc(l.action)}</span></td>
        <td>
          <strong>${esc(l.incoming_title || '(untitled)')}</strong>
          <div class="muted">${esc(l.incoming_external_id || 'no external_id')} · ${l.latency_ms} ms</div>
        </td>
        <td>${l.similarity_score !== null ? `${Math.round(l.similarity_score * 100)}%` : '—'}</td>
        <td>${esc((l.reasons || [])[0] || '')}</td>
      </tr>
    `).join('')
    : '<tr><td colspan="5" class="muted">No audit entries matching filter.</td></tr>';

  const legacyRows = legacyRes.data.records || [];
  const pendingCount = legacyRows.filter((r) => r.processed === 0).length;
  document.getElementById('tab-legacy-count').textContent = pendingCount;
  document.getElementById('legacy-tbody').innerHTML = legacyRows.length
    ? legacyRows.map((l) => {
      const p = l.raw_payload || {};
      return `
        <tr>
          <td>#${l.id}</td>
          <td><span class="badge ${l.processed ? 'badge-UNIQUE' : 'badge-EXACT_REDUNDANT'}">${l.processed ? 'CLEANSED' : 'PENDING'}</span></td>
          <td>
            <strong>${esc(p.title || '(untitled)')}</strong>
            <div class="muted">${esc(p.external_id || p.entity_type || 'record')} — ${esc(p.content || '')}</div>
          </td>
          <td>${formatBytes(l.payload_bytes)}</td>
          <td class="muted">${esc(l.ingested_at)}</td>
        </tr>
      `;
    }).join('')
    : '<tr><td colspan="5" class="muted">No staged legacy records. Click "Stage Legacy Dump" to simulate uncleaned cloud data.</td></tr>';
}

// Mode switcher (Single vs Batch)
document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.mode-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.mode-pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`mode-${btn.dataset.mode}`).classList.add('active');
  });
});

// Preset chips
document.querySelectorAll('.chip[data-preset]').forEach((chip) => {
  chip.addEventListener('click', () => {
    const p = PRESETS[chip.dataset.preset];
    if (!p) return;
    document.getElementById('f-external-id').value = p.external_id;
    document.getElementById('f-entity-type').value = p.entity_type;
    document.getElementById('f-title').value = p.title;
    document.getElementById('f-email').value = p.email;
    document.getElementById('f-category').value = p.category;
    document.getElementById('f-amount').value = p.amount;
    document.getElementById('f-content').value = p.content;
    document.getElementById('f-metadata').value = p.metadata;
    showToast(`Loaded preset: ${chip.textContent}`, 'ok');
  });
});

document.getElementById('btn-clear-form').addEventListener('click', () => {
  document.getElementById('ingest-form').reset();
  document.getElementById('f-metadata').value = '{}';
  document.getElementById('verdict-box').classList.add('hidden');
});

document.getElementById('btn-dry-run').addEventListener('click', async () => {
  try {
    const record = collectFormRecord();
    const { data } = await api('/api/validate', { method: 'POST', body: JSON.stringify({ record }) });
    renderVerdict(data, true);
  } catch (err) {
    showToast(err.message, 'bad');
  }
});

document.getElementById('ingest-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const record = collectFormRecord();
    const { data } = await api('/api/ingest', { method: 'POST', body: JSON.stringify({ record }) });
    renderVerdict(data, false);
    const variant = data.shouldAppend ? 'ok' : (data.classification.includes('INVALID') ? 'bad' : 'warn');
    showToast(`${data.classification} → ${data.action}`, variant);
    await refreshDashboard();
  } catch (err) {
    showToast(err.message, 'bad');
  }
});

// Batch upload & run
document.getElementById('batch-file-input').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const text = await file.text();
  document.getElementById('batch-json-input').value = text;
  showToast(`Loaded ${file.name}`, 'ok');
});

document.getElementById('btn-load-sample-batch').addEventListener('click', async () => {
  const { data } = await api('/api/samples');
  const sample = data.sampleStream.slice(0, 6).map(({ expected, ...rest }) => rest);
  document.getElementById('batch-json-input').value = JSON.stringify(sample, null, 2);
});

document.getElementById('btn-run-batch').addEventListener('click', async () => {
  try {
    const parsed = JSON.parse(document.getElementById('batch-json-input').value);
    if (!Array.isArray(parsed)) throw new Error('Batch JSON must be an array [...]');
    const { data } = await api('/api/ingest/batch', {
      method: 'POST',
      body: JSON.stringify({ records: parsed })
    });
    const s = data.summary;
    const box = document.getElementById('batch-summary-box');
    box.classList.remove('hidden');
    box.innerHTML = `
      <div class="verdict-top">
        <span class="badge badge-UNIQUE">BATCH COMPLETE</span>
        <span class="verdict-meta">${s.total} processed · ${formatBytes(s.bytesSaved)} saved</span>
      </div>
      <ul class="verdict-reasons">
        <li>Appended: <strong>${s.appended}</strong> (${s.unique} Unique, ${s.falsePositiveCleared} False Positives cleared)</li>
        <li>Duplicates Blocked: <strong>${s.exactRedundantBlocked + s.nearRedundantBlocked}</strong> (${s.exactRedundantBlocked} Exact, ${s.nearRedundantBlocked} Near)</li>
        <li>Invalid / Conflicts Rejected: <strong>${s.invalidRejected}</strong></li>
      </ul>
    `;
    showToast(`Batch done: ${s.appended} appended, ${s.exactRedundantBlocked + s.nearRedundantBlocked} blocked`, 'ok');
    await refreshDashboard();
  } catch (err) {
    showToast(err.message, 'bad');
  }
});

// Top toolbar buttons
document.getElementById('btn-seed').addEventListener('click', async () => {
  const { data } = await api('/api/demo/seed', { method: 'POST', body: '{}' });
  showToast(`Stream processed: ${data.summary.appended} appended, ${data.summary.exactRedundantBlocked + data.summary.nearRedundantBlocked} blocked`, 'ok');
  await refreshDashboard();
});

document.getElementById('btn-stage-legacy').addEventListener('click', async () => {
  const { data } = await api('/api/legacy/stage', { method: 'POST', body: '{}' });
  showToast(`Staged ${data.stagedCount} dirty legacy records. Click "Compact & Cleanse DB".`, 'warn');
  await refreshDashboard();
});

document.getElementById('btn-compact').addEventListener('click', async () => {
  const { data } = await api('/api/compact', { method: 'POST', body: '{}' });
  showToast(`Compaction complete: ${data.totalRedundantRemoved} redundant removed, ${formatBytes(data.totalBytesReclaimed)} reclaimed`, 'ok');
  await refreshDashboard();
});

document.getElementById('btn-reset').addEventListener('click', async () => {
  await api('/api/reset', { method: 'POST', body: '{}' });
  document.getElementById('verdict-box').classList.add('hidden');
  document.getElementById('batch-summary-box').classList.add('hidden');
  document.querySelectorAll('#pipeline-steps .p-step').forEach((s) => s.classList.remove('active-stage', 'done-stage', 'blocked-stage'));
  document.getElementById('pipeline-status-text').textContent = 'Ready for incoming entries';
  showToast('Cloud database and audit logs reset.', 'warn');
  await refreshDashboard();
});

// Table row inspection
document.getElementById('cloud-tbody').addEventListener('click', (e) => {
  const row = e.target.closest('tr[data-cloud-idx]');
  if (!row) return;
  const r = latestRecords[Number(row.dataset.cloudIdx)];
  if (!r) return;
  openModal(`Verified Cloud Record #${r.id}`, [
    ['Classification', `<span class="badge badge-${esc(r.classification)}">${esc(r.classification)}</span>`],
    ['Record UUID', `<code>${esc(r.record_uuid)}</code>`],
    ['External ID', esc(r.external_id || '—')],
    ['Content Hash', `<code>${esc(r.content_hash)}</code>`],
    ['Strict Fingerprint', `<code>${esc(r.strict_fingerprint)}</code>`],
    ['Appended At', esc(r.appended_at)]
  ], {
    entity_type: r.entity_type,
    title: r.title,
    email: r.email,
    category: r.category,
    amount: r.amount,
    content: r.content,
    metadata: r.metadata
  });
});

document.getElementById('audit-tbody').addEventListener('click', (e) => {
  const row = e.target.closest('tr[data-audit-idx]');
  if (!row) return;
  const l = latestAuditLogs[Number(row.dataset.auditIdx)];
  if (!l) return;
  openModal(`Audit Log #${l.id}`, [
    ['Classification', `<span class="badge badge-${esc(l.classification)}">${esc(l.classification)}</span>`],
    ['Action', `<span class="action-tag">${esc(l.action)}</span>`],
    ['Confidence', `${Math.round((l.confidence || 0) * 100)}%`],
    ['Similarity', l.similarity_score !== null ? `${Math.round(l.similarity_score * 100)}%` : '—'],
    ['Matched ID', l.matched_record_id ? `#${l.matched_record_id}` : 'None'],
    ['Latency', `${l.latency_ms} ms`],
    ['Reasons', (l.reasons || []).map((x) => esc(x)).join('<br/>')]
  ], l.raw_payload);
});

document.getElementById('modal-close').addEventListener('click', closeModal);
document.getElementById('detail-modal').addEventListener('click', (e) => {
  if (e.target.id === 'detail-modal') closeModal();
});

document.getElementById('search-input').addEventListener('input', () => refreshDashboard());
document.getElementById('class-filter').addEventListener('change', () => refreshDashboard());

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

refreshDashboard();
