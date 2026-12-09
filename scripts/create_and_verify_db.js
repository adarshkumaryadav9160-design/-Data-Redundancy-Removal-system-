const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { CloudDatabase } = require('../src/cloudDb');
const { RedundancyRemovalPipeline } = require('../src/pipeline');

const DB_PATH = path.join(__dirname, '..', 'data', 'verified_cloud_db.sqlite');

// Remove previous verification DB files for a clean reproducible run
for (const suffix of ['', '-wal', '-shm']) {
  const target = `${DB_PATH}${suffix}`;
  if (fs.existsSync(target)) fs.unlinkSync(target);
}

// 1. Realistic dirty legacy dataset (simulating an uncleaned database before our software runs)
const DIRTY_LEGACY_RECORDS = [
  // Unique baseline records
  {
    external_id: 'ORD-5001',
    entity_type: 'transaction',
    title: 'Cloud Compute Cluster Subscription',
    email: 'ops@finpulse.io',
    category: 'billing',
    content: 'Monthly reserved GPU instance cluster A100 payment',
    amount: 1250.0,
    timestamp: '2026-12-09T08:00:00Z',
    metadata: { invoice_no: 'ORD-5001', region: 'us-east-1' }
  },
  {
    external_id: 'USR-7001',
    entity_type: 'customer',
    title: 'Priya Sharma',
    email: 'priya.sharma@techcorp.in',
    category: 'enterprise',
    content: 'Enterprise data warehouse customer onboarding profile',
    amount: 499.0,
    metadata: { city: 'Bengaluru', tier: 'enterprise' }
  },
  {
    external_id: 'NODE-9001',
    entity_type: 'telemetry',
    title: 'Disk Usage Threshold Warning',
    category: 'infrastructure',
    content: 'NVMe storage volume on db-shard-01 reached 88% capacity',
    amount: 88.0,
    timestamp: '2026-12-09T09:00:00Z',
    metadata: { host: 'db-shard-01', cluster: 'ap-south' }
  },

  // Exact & near duplicates in legacy dump (should be REMOVED)
  {
    entity_type: 'customer',
    title: '  PRIYA SHARMA  ',
    email: 'PRIYA.SHARMA@TECHCORP.IN',
    category: 'Enterprise',
    content: 'Enterprise data warehouse customer onboarding profile!',
    amount: 499,
    metadata: { tier: 'enterprise', city: 'Bengaluru' }
  },
  {
    entity_type: 'customer',
    title: 'Priya Sharma',
    email: 'priya.sharma@techcorp.in',
    category: 'enterprise',
    content: 'Enterprise data warehouse customer onboarding profiles',
    amount: 499.0,
    metadata: { city: 'Bengaluru', tier: 'enterprise' }
  },
  {
    external_id: 'ORD-5001',
    entity_type: 'transaction',
    title: 'Cloud Compute Cluster Subscription',
    email: 'ops@finpulse.io',
    category: 'billing',
    content: 'Monthly reserved GPU instance cluster A100 payment',
    amount: 1250.0,
    timestamp: '2026-12-09T08:00:00Z',
    metadata: { invoice_no: 'ORD-5001', region: 'us-east-1' }
  },

  // False positives in legacy dump (high similarity, distinct real entities -> MUST BE PRESERVED)
  {
    external_id: 'USR-7002',
    entity_type: 'customer',
    title: 'Priya Sharma',
    email: 'priya.sharma.mumbai@techcorp.in',
    category: 'enterprise',
    content: 'Enterprise data warehouse customer onboarding profile',
    amount: 499.0,
    metadata: { city: 'Mumbai', tier: 'enterprise' }
  },
  {
    external_id: 'NODE-9002',
    entity_type: 'telemetry',
    title: 'Disk Usage Threshold Warning',
    category: 'infrastructure',
    content: 'NVMe storage volume on db-shard-02 reached 88% capacity',
    amount: 88.0,
    timestamp: '2026-12-09T09:01:00Z',
    metadata: { host: 'db-shard-02', cluster: 'ap-south' }
  },
  {
    external_id: 'ORD-5002',
    entity_type: 'transaction',
    title: 'Cloud Compute Cluster Subscription',
    email: 'ops@finpulse.io',
    category: 'billing',
    content: 'Monthly reserved GPU instance cluster A100 payment',
    amount: 1890.0,
    timestamp: '2026-12-09T11:30:00Z',
    metadata: { invoice_no: 'ORD-5002', region: 'us-east-1' }
  },

  // Invalid legacy row (should be REJECTED)
  {
    entity_type: 'customer',
    title: '',
    content: '   ',
    email: 'invalid-email'
  }
];

// 2. Live incoming stream checked against the cleansed database
const INCOMING_TEST_STREAM = [
  {
    record: {
      external_id: 'DOC-101',
      entity_type: 'document',
      title: 'Zero-Trust IAM Policy',
      category: 'security',
      content: 'Mandatory MFA and short-lived STS tokens for all production roles'
    },
    expected: 'UNIQUE'
  },
  {
    record: {
      entity_type: 'document',
      title: '  ZERO-TRUST IAM POLICY  ',
      category: 'Security',
      content: 'Mandatory MFA and short-lived STS tokens for all production roles!'
    },
    expected: 'EXACT_REDUNDANT'
  },
  {
    record: {
      entity_type: 'document',
      title: 'zero trust iam policy',
      category: 'security',
      content: 'Mandatory MFA and short-lived STS tokens for all production roles.'
    },
    expected: 'NEAR_REDUNDANT'
  },
  {
    record: {
      entity_type: 'telemetry',
      title: 'Disk Usage Threshold Warning',
      category: 'infrastructure',
      content: 'NVMe storage volume on db shard 02 reached 88 percent capacity',
      amount: 88.0,
      timestamp: '2026-12-09T09:02:00Z',
      metadata: { host: 'db-shard-02', cluster: 'ap-south' }
    },
    expected: 'NEAR_REDUNDANT'
  },
  {
    record: {
      external_id: 'NODE-9003',
      entity_type: 'telemetry',
      title: 'Disk Usage Threshold Warning',
      category: 'infrastructure',
      content: 'NVMe storage volume on db-shard-03 reached 88% capacity',
      amount: 91.5,
      timestamp: '2026-12-09T09:02:00Z',
      metadata: { host: 'db-shard-03', cluster: 'ap-south' }
    },
    expected: 'FALSE_POSITIVE'
  },
  {
    record: {
      external_id: 'ORD-5001',
      entity_type: 'transaction',
      title: 'Unauthorized Refund Override',
      email: 'attacker@evil.net',
      category: 'refund',
      content: 'Mutated payload attempting to overwrite ORD-5001',
      amount: 99999.0
    },
    expected: 'CONFLICT_INVALID'
  }
];

console.log(`=== Creating & Verifying Database at: ${DB_PATH} ===\n`);

const cloudDb = new CloudDatabase(DB_PATH);
const pipeline = new RedundancyRemovalPipeline(cloudDb);

// Step 1: Stage dirty legacy dataset
const stagedCount = cloudDb.stageLegacyRecords(DIRTY_LEGACY_RECORDS);
console.log(`[1] Created legacy_staging_records with ${stagedCount} raw dirty records.`);

// Step 2: Run compaction & cleansing on the dirty database
const compactionReport = pipeline.compactAndCleanDatabase();
console.log('[2] Legacy Database Cleansing & Compaction Report:');
console.log(JSON.stringify({
  scanned: compactionReport.legacyMigration.scanned,
  migratedVerified: compactionReport.legacyMigration.migratedVerified,
  falsePositivesPreserved: compactionReport.legacyMigration.falsePositivesPreserved,
  duplicatesRemoved: compactionReport.legacyMigration.duplicatesRemoved,
  invalidRemoved: compactionReport.legacyMigration.invalidRemoved,
  bytesReclaimed: compactionReport.totalBytesReclaimed
}, null, 2));

assert.equal(compactionReport.legacyMigration.migratedVerified, 6);
assert.equal(compactionReport.legacyMigration.falsePositivesPreserved, 3);
assert.equal(compactionReport.legacyMigration.duplicatesRemoved, 3);
assert.equal(compactionReport.legacyMigration.invalidRemoved, 1);

// Step 3: Validate new incoming records against the populated SQLite DB
console.log('\n[3] Testing Live Validation Pipeline Against Populated Database:');
let passed = 0;
for (const tc of INCOMING_TEST_STREAM) {
  const res = pipeline.validateAndIngest(tc.record);
  const ok = res.classification === tc.expected;
  if (ok) passed++;
  console.log(
    `  - ${tc.record.title.padEnd(35)} | Got: ${res.classification.padEnd(16)} | Action: ${res.action.padEnd(6)} | Expected: ${tc.expected.padEnd(16)} | ${ok ? 'PASS' : 'FAIL'}`
  );
  assert.equal(res.classification, tc.expected);
}

// Step 4: Verify SQLite DB-level UNIQUE constraint guardrail
console.log('\n[4] Testing SQLite UNIQUE Constraint Atomic Guardrail...');
const sampleStored = cloudDb.records[0];
let uniqueGuardrailTriggered = false;
try {
  cloudDb.appendVerifiedRecord({
    classification: 'UNIQUE',
    shouldAppend: true,
    verified: true,
    normalized: sampleStored
  });
} catch (err) {
  uniqueGuardrailTriggered = String(err.message).includes('UNIQUE constraint failed');
}
assert.equal(uniqueGuardrailTriggered, true, 'SQLite UNIQUE constraint must block forced duplicate insert');
console.log('  - Forced duplicate insert rejected by SQLite UNIQUE constraint: PASS');

const finalMetrics = cloudDb.getMetrics();
cloudDb.close();

// Step 5: Independently open and inspect the created SQLite file via raw SQL
console.log('\n[5] Independent SQLite File Inspection (PRAGMA & SQL Audit):');
const rawSql = new DatabaseSync(DB_PATH);
const integrity = rawSql.prepare('PRAGMA integrity_check').get();
const storedCount = rawSql.prepare('SELECT COUNT(*) AS c FROM cloud_records').get().c;
const dupHashes = rawSql.prepare(
  'SELECT COUNT(*) AS c FROM (SELECT strict_fingerprint FROM cloud_records GROUP BY strict_fingerprint HAVING COUNT(*) > 1)'
).get().c;
const auditCount = rawSql.prepare('SELECT COUNT(*) AS c FROM validation_audit_log').get().c;
const rowsPreview = rawSql.prepare(
  'SELECT id, external_id, classification, title, substr(content_hash, 1, 12) AS hash_prefix FROM cloud_records ORDER BY id ASC'
).all();
rawSql.close();

const dbFileBytes = fs.statSync(DB_PATH).size;

console.log(`  - SQLite File Size: ${dbFileBytes} bytes`);
console.log(`  - PRAGMA integrity_check: ${integrity.integrity_check}`);
console.log(`  - cloud_records total rows: ${storedCount} (0 duplicate fingerprints: ${dupHashes === 0 ? 'VERIFIED' : 'FAILED'})`);
console.log(`  - validation_audit_log total entries: ${auditCount}`);
console.log('\n[6] Stored Verified Records in verified_cloud_db.sqlite:');
console.table(rowsPreview);

console.log('\n[7] Summary Metrics:');
console.log(JSON.stringify(finalMetrics, null, 2));
console.log(`\nALL CHECKS PASSED (${passed}/${INCOMING_TEST_STREAM.length} stream tests + legacy cleansing + SQLite constraints).`);
