const test = require('node:test');
const assert = require('node:assert/strict');
const { CloudDatabase } = require('../src/cloudDb');
const { RedundancyRemovalPipeline } = require('../src/pipeline');
const { SAMPLE_STREAM, LEGACY_DIRTY_DATASET } = require('../src/sampleData');

test('SAMPLE_STREAM achieves 100% classification accuracy and appends only unique & false-positive verified records', () => {
  const db = new CloudDatabase(':memory:');
  const pipeline = new RedundancyRemovalPipeline(db);

  for (const item of SAMPLE_STREAM) {
    const { expected, ...record } = item;
    const res = pipeline.validateAndIngest(record);
    assert.equal(res.classification, expected, `Expected ${expected} for "${record.title}", got ${res.classification}`);
  }

  const metrics = db.getMetrics();
  // 3 UNIQUE + 3 FALSE_POSITIVE = 6 stored
  assert.equal(metrics.cloudDatabase.totalStoredRecords, 6);
  assert.equal(metrics.cloudDatabase.uniqueRecords, 3);
  assert.equal(metrics.cloudDatabase.falsePositiveClearedRecords, 3);
  assert.equal(metrics.cloudDatabase.integrityVerified, true);
  assert.equal(metrics.validationPipeline.totalRedundantBlocked, 3);
  assert.equal(metrics.validationPipeline.totalRejectedInvalid, 2);
  db.close();
});

test('ingestBatch catches intra-batch duplicates and blocks duplicate appends', () => {
  const db = new CloudDatabase(':memory:');
  const pipeline = new RedundancyRemovalPipeline(db);

  const batch = [
    { title: 'Weekly Sync Note', content: 'Action items for engineering sprint 14' },
    { title: 'weekly sync note', content: 'Action items for engineering sprint 14!' },
    { title: 'Weekly Sync Note', content: 'Action items for engineering sprint 15' } // different sprint number -> FALSE_POSITIVE
  ];

  const { summary, results } = pipeline.ingestBatch(batch);
  assert.equal(summary.total, 3);
  assert.equal(summary.appended, 2);
  assert.equal(summary.unique, 1);
  assert.equal(summary.falsePositiveCleared, 1);
  assert.equal(summary.exactRedundantBlocked, 1);
  assert.equal(results[1].classification, 'EXACT_REDUNDANT');
  assert.equal(results[2].classification, 'FALSE_POSITIVE');
  db.close();
});

test('CloudDatabase enforces append-only guardrail against unverified writes and duplicate fingerprints', () => {
  const db = new CloudDatabase(':memory:');
  assert.throws(() => {
    db.appendVerifiedRecord({
      classification: 'EXACT_REDUNDANT',
      shouldAppend: false,
      verified: false
    });
  }, /Refusing to append/);

  const pipeline = new RedundancyRemovalPipeline(db);
  const first = pipeline.validateAndIngest({ title: 'Immutable Entry', content: 'Alpha payload' });
  assert.equal(first.shouldAppend, true);

  // Even if classifier is bypassed, DB strict_fingerprint UNIQUE constraint prevents duplicate write
  assert.throws(() => {
    db.appendVerifiedRecord({
      classification: 'UNIQUE',
      shouldAppend: true,
      verified: true,
      normalized: first.normalized
    });
  }, /UNIQUE constraint failed/);

  db.close();
});

test('compactAndCleanDatabase deduplicates legacy staging records and preserves false positives', () => {
  const db = new CloudDatabase(':memory:');
  const pipeline = new RedundancyRemovalPipeline(db);

  const staged = db.stageLegacyRecords(LEGACY_DIRTY_DATASET);
  assert.equal(staged, 6);

  const report = pipeline.compactAndCleanDatabase();
  assert.equal(report.legacyMigration.scanned, 6);
  // LEG-01 (unique), LEG-02 (false positive - v2 / region-02), LEG-03 (unique) => 3 stored, 3 duplicates removed
  assert.equal(report.legacyMigration.migratedVerified, 3);
  assert.equal(report.legacyMigration.falsePositivesPreserved, 1);
  assert.equal(report.totalRedundantRemoved, 3);
  assert.ok(report.totalBytesReclaimed > 0);
  assert.equal(report.metricsAfterCompaction.cloudDatabase.totalStoredRecords, 3);
  assert.equal(report.metricsAfterCompaction.cloudDatabase.integrityVerified, true);

  db.close();
});
