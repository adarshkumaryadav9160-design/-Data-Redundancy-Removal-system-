const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeRecord } = require('../src/normalizer');
const { computeRecordSimilarity } = require('../src/similarity');
const { CLASSIFICATION, classifyRecord } = require('../src/classifier');

function buildContext(rawItems) {
  const ctx = {
    records: [],
    byHash: new Map(),
    byExternalId: new Map(),
    byBlockingKey: new Map()
  };
  rawItems.forEach((item, idx) => {
    const norm = { ...normalizeRecord(item), id: idx + 1 };
    ctx.records.push(norm);
    if (!ctx.byHash.has(norm.contentHash)) ctx.byHash.set(norm.contentHash, norm);
    if (norm.externalId) ctx.byExternalId.set(norm.externalId.toLowerCase(), norm);
  });
  return ctx;
}

test('normalizer produces identical SHA-256 hash regardless of casing, whitespace, or metadata key order', () => {
  const a = normalizeRecord({
    title: '  Alice Chen ',
    email: 'ALICE@ACME.IO',
    content: 'Enterprise cloud   account!',
    metadata: { b: 2, a: 1 }
  });
  const b = normalizeRecord({
    title: 'alice chen',
    email: 'alice@acme.io',
    content: 'enterprise cloud account',
    metadata: { a: 1, b: 2 }
  });
  assert.equal(a.contentHash, b.contentHash);
});

test('classifier marks first clean entry as UNIQUE and appends', () => {
  const ctx = buildContext([]);
  const res = classifyRecord({
    external_id: 'REC-1',
    title: 'System Backup Policy',
    content: 'Daily incremental snapshot at 02:00 UTC'
  }, ctx);

  assert.equal(res.classification, CLASSIFICATION.UNIQUE);
  assert.equal(res.shouldAppend, true);
  assert.equal(res.verified, true);
});

test('classifier blocks EXACT_REDUNDANT and NEAR_REDUNDANT records', () => {
  const ctx = buildContext([
    {
      external_id: 'CUST-1',
      entity_type: 'customer',
      title: 'Alice Chen',
      email: 'alice@acme.io',
      content: 'Enterprise cloud storage account with multi-region replication enabled'
    }
  ]);

  const exactDup = classifyRecord({
    entity_type: 'customer',
    title: '  ALICE CHEN ',
    email: 'ALICE@ACME.IO',
    content: 'Enterprise cloud storage account with multi-region replication enabled!'
  }, ctx);
  assert.equal(exactDup.classification, CLASSIFICATION.EXACT_REDUNDANT);
  assert.equal(exactDup.shouldAppend, false);

  const nearDup = classifyRecord({
    entity_type: 'customer',
    title: 'Alice Chen',
    email: 'alice@acme.io',
    content: 'Enterprise cloud storage account with multi region replication enabled'
  }, ctx);
  assert.equal(nearDup.classification, CLASSIFICATION.NEAR_REDUNDANT);
  assert.equal(nearDup.shouldAppend, false);
});

test('classifier disambiguates FALSE_POSITIVE cases and allows append', () => {
  const ctx = buildContext([
    {
      external_id: 'TEL-1',
      entity_type: 'telemetry',
      title: 'CPU Utilization Spike Alert',
      category: 'infrastructure',
      content: 'High CPU utilization detected on worker-node-01 exceeding 92% threshold',
      amount: 92.4,
      timestamp: '2026-12-09T10:00:00Z',
      metadata: { host: 'worker-node-01' }
    },
    {
      external_id: 'CUST-1',
      entity_type: 'customer',
      title: 'Alice Chen',
      email: 'alice.us@acme.io',
      content: 'Enterprise cloud storage subscription'
    }
  ]);

  // High text similarity (~94%) but distinct numeric node & metadata.host
  const fpNode = classifyRecord({
    external_id: 'TEL-2',
    entity_type: 'telemetry',
    title: 'CPU Utilization Spike Alert',
    category: 'infrastructure',
    content: 'High CPU utilization detected on worker-node-02 exceeding 92% threshold',
    amount: 92.4,
    timestamp: '2026-12-09T10:01:00Z',
    metadata: { host: 'worker-node-02' }
  }, ctx);
  assert.equal(fpNode.classification, CLASSIFICATION.FALSE_POSITIVE);
  assert.equal(fpNode.shouldAppend, true);
  assert.equal(fpNode.verified, true);

  // Same name & description, different email address
  const fpEmail = classifyRecord({
    external_id: 'CUST-2',
    entity_type: 'customer',
    title: 'Alice Chen',
    email: 'alice.uk@acme.io',
    content: 'Enterprise cloud storage subscription'
  }, ctx);
  assert.equal(fpEmail.classification, CLASSIFICATION.FALSE_POSITIVE);
  assert.equal(fpEmail.shouldAppend, true);

  // Identical payload but separated outside replay window with distinct external_id
  const fpSeparateOccurrence = classifyRecord({
    external_id: 'TEL-3',
    entity_type: 'telemetry',
    title: 'CPU Utilization Spike Alert',
    category: 'infrastructure',
    content: 'High CPU utilization detected on worker-node-01 exceeding 92% threshold',
    amount: 92.4,
    timestamp: '2026-12-09T14:00:00Z',
    metadata: { host: 'worker-node-01' }
  }, ctx);
  assert.equal(fpSeparateOccurrence.classification, CLASSIFICATION.FALSE_POSITIVE);
  assert.equal(fpSeparateOccurrence.shouldAppend, true);
});

test('classifier rejects INVALID schema and CONFLICT_INVALID ID hijacks', () => {
  const ctx = buildContext([
    {
      external_id: 'INV-100',
      entity_type: 'transaction',
      title: 'Cloud Storage Invoice',
      content: 'Monthly storage invoice for November',
      amount: 100
    }
  ]);

  const invalid = classifyRecord({ title: '  ', content: '', email: 'not-an-email' }, ctx);
  assert.equal(invalid.classification, CLASSIFICATION.INVALID);
  assert.equal(invalid.shouldAppend, false);

  const conflict = classifyRecord({
    external_id: 'INV-100',
    entity_type: 'transaction',
    title: 'Fraudulent Override',
    content: 'Completely different payload trying to reuse INV-100',
    amount: 9999
  }, ctx);
  assert.equal(conflict.classification, CLASSIFICATION.CONFLICT_INVALID);
  assert.equal(conflict.shouldAppend, false);
});

test('similarity helper ranks identical text at 1 and disjoint text near 0', () => {
  const a = normalizeRecord({ title: 'Alpha Beta', content: 'Cloud database storage' });
  const b = normalizeRecord({ title: 'Alpha Beta', content: 'Cloud database storage' });
  const c = normalizeRecord({ title: 'Zebra Quantum', content: 'Photosynthesis orbital mechanics' });

  assert.equal(computeRecordSimilarity(a, b).overall, 1);
  assert.ok(computeRecordSimilarity(a, c).overall < 0.35);
});
