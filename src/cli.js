const fs = require('node:fs');
const path = require('node:path');
const { CloudDatabase } = require('./cloudDb');
const { RedundancyRemovalPipeline } = require('./pipeline');
const { SAMPLE_STREAM, LEGACY_DIRTY_DATASET } = require('./sampleData');

function printUsage() {
  console.log(`
Data Redundancy Removal System CLI

Usage:
  node src/cli.js demo                Run end-to-end classification & compaction benchmark (in-memory)
  node src/cli.js ingest <file.json>  Validate and ingest a JSON array or object into the Cloud DB
  node src/cli.js compact             Deduplicate staged legacy records and compact Cloud DB
  node src/cli.js metrics             Show Cloud DB integrity, accuracy, and efficiency metrics
  node src/cli.js reset               Reset local Cloud DB (data/cloud_db.sqlite)
`);
}

function runDemo() {
  const db = new CloudDatabase(':memory:');
  const pipeline = new RedundancyRemovalPipeline(db);

  console.log('=== Phase 1: Streaming Ingestion Validation (Unique vs Redundant vs False Positive) ===');
  let exactAccuracyMatches = 0;

  for (let i = 0; i < SAMPLE_STREAM.length; i++) {
    const { expected, ...record } = SAMPLE_STREAM[i];
    const res = pipeline.validateAndIngest(record);
    const matched = res.classification === expected;
    if (matched) exactAccuracyMatches++;

    const simStr = res.similarity ? `${(res.similarity.overall * 100).toFixed(1)}%` : 'n/a';
    console.log(
      `[${String(i + 1).padStart(2, '0')}] ${res.classification.padEnd(16)} | Action: ${res.action.padEnd(6)} | Sim: ${simStr.padStart(6)} | Expected: ${expected.padEnd(16)} | ${matched ? 'PASS' : 'FAIL'}`
    );
    console.log(`     Reason: ${res.reasons[0]}`);
  }

  console.log('\n=== Phase 2: Legacy Uncleaned Data Staging & Retroactive Compaction ===');
  const staged = db.stageLegacyRecords(LEGACY_DIRTY_DATASET);
  console.log(`Staged ${staged} unchecked legacy records.`);
  const compaction = pipeline.compactAndCleanDatabase();
  console.log('Compaction Report:', JSON.stringify({
    legacyScanned: compaction.legacyMigration.scanned,
    migratedVerified: compaction.legacyMigration.migratedVerified,
    falsePositivesPreserved: compaction.legacyMigration.falsePositivesPreserved,
    duplicatesRemoved: compaction.totalRedundantRemoved,
    bytesReclaimed: compaction.totalBytesReclaimed
  }, null, 2));

  console.log('\n=== Final Cloud Database Accuracy & Efficiency Metrics ===');
  console.log(JSON.stringify(db.getMetrics(), null, 2));
  console.log(`\nClassification Benchmark Accuracy: ${exactAccuracyMatches}/${SAMPLE_STREAM.length} (${((exactAccuracyMatches / SAMPLE_STREAM.length) * 100).toFixed(1)}%)`);
  db.close();
}

function main() {
  const [, , cmd, arg] = process.argv;
  if (!cmd || cmd === 'help' || cmd === '--help') {
    printUsage();
    return;
  }

  if (cmd === 'demo') {
    runDemo();
    return;
  }

  const dbPath = process.env.CLOUD_DB_PATH || path.join(process.cwd(), 'data', 'cloud_db.sqlite');
  const db = new CloudDatabase(dbPath);
  const pipeline = new RedundancyRemovalPipeline(db);

  try {
    if (cmd === 'ingest') {
      if (!arg) {
        console.error('Error: please supply a path to a JSON file.');
        process.exitCode = 1;
        return;
      }
      const raw = JSON.parse(fs.readFileSync(path.resolve(arg), 'utf8'));
      const output = Array.isArray(raw) ? pipeline.ingestBatch(raw) : pipeline.validateAndIngest(raw);
      console.log(JSON.stringify(output, null, 2));
    } else if (cmd === 'compact') {
      console.log(JSON.stringify(pipeline.compactAndCleanDatabase(), null, 2));
    } else if (cmd === 'metrics') {
      console.log(JSON.stringify(db.getMetrics(), null, 2));
    } else if (cmd === 'reset') {
      db.resetAll();
      console.log('Cloud database reset.');
    } else {
      console.error(`Unknown command: ${cmd}`);
      printUsage();
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}

main();
