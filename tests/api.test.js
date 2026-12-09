const test = require('node:test');
const assert = require('node:assert/strict');
const { createAppServer } = require('../src/server');

test('REST API endpoints validate, ingest, prevent duplicates, compact legacy data, and serve dashboard', async () => {
  const { server, db } = createAppServer({ dbPath: ':memory:' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check & static HTML
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');
    assert.equal(health.integrityVerified, true);

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Data Redundancy Removal System'));

    // 2. Dry-run validate does not mutate DB
    const dryRes = await fetch(`${baseUrl}/api/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'API Gateway Config', content: 'Rate limit 1000 req/min' })
    });
    assert.equal(dryRes.status, 200);
    const dry = await dryRes.json();
    assert.equal(dry.classification, 'UNIQUE');
    assert.equal(dry.appendedRecord, null);

    // 3. Ingest unique record (201)
    const ing1 = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'API Gateway Config', content: 'Rate limit 1000 req/min' })
    });
    assert.equal(ing1.status, 201);
    const ing1Data = await ing1.json();
    assert.equal(ing1Data.classification, 'UNIQUE');
    assert.ok(ing1Data.appendedRecord.id > 0);

    // 4. Duplicate ingest is blocked (200, not appended)
    const ing2 = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'api gateway config', content: 'Rate limit 1000 req/min!' })
    });
    assert.equal(ing2.status, 200);
    const ing2Data = await ing2.json();
    assert.equal(ing2Data.classification, 'EXACT_REDUNDANT');
    assert.equal(ing2Data.shouldAppend, false);
    assert.equal(ing2Data.appendedRecord, null);

    // 5. False positive ingest (different numeric limit) is cleared & appended (201)
    const ing3 = await fetch(`${baseUrl}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'API Gateway Config', content: 'Rate limit 2500 req/min' })
    });
    assert.equal(ing3.status, 201);
    const ing3Data = await ing3.json();
    assert.equal(ing3Data.classification, 'FALSE_POSITIVE');
    assert.equal(ing3Data.shouldAppend, true);

    // 6. Stage legacy dump & run compaction
    const stageRes = await fetch(`${baseUrl}/api/legacy/stage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(stageRes.status, 200);

    const compactRes = await fetch(`${baseUrl}/api/compact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(compactRes.status, 200);
    const compactData = await compactRes.json();
    assert.equal(compactData.totalRedundantRemoved, 3);

    // 7. Records & Audit & Metrics
    const metricsRes = await fetch(`${baseUrl}/api/metrics`);
    const metrics = await metricsRes.json();
    assert.equal(metrics.cloudDatabase.totalStoredRecords, 5);
    assert.equal(metrics.cloudDatabase.integrityVerified, true);

    const recordsRes = await fetch(`${baseUrl}/api/records`);
    const recordsData = await recordsRes.json();
    assert.equal(recordsData.records.length, 5);

    const auditRes = await fetch(`${baseUrl}/api/audit`);
    const auditData = await auditRes.json();
    assert.ok(auditData.logs.length >= 9);

    // 8. Reset
    const resetRes = await fetch(`${baseUrl}/api/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(resetRes.status, 200);
    const resetData = await resetRes.json();
    assert.equal(resetData.metrics.cloudDatabase.totalStoredRecords, 0);
  } finally {
    db.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
