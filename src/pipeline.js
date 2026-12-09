const { performance } = require('node:perf_hooks');
const { CLASSIFICATION, classifyRecord } = require('./classifier');

class RedundancyRemovalPipeline {
  constructor(cloudDb, defaultOptions = {}) {
    this.db = cloudDb;
    this.defaultOptions = defaultOptions;
  }

  /**
   * Validates a single record against existing Cloud DB entries WITHOUT mutating the database.
   */
  dryRunValidate(rawRecord, options = {}) {
    const start = performance.now();
    const result = classifyRecord(rawRecord, this.db.getValidationContext(), {
      ...this.defaultOptions,
      ...options
    });
    const latencyMs = Number((performance.now() - start).toFixed(3));
    return {
      ...result,
      latencyMs,
      appendedRecord: null
    };
  }

  /**
   * Validates, classifies, prevents duplicates, and appends ONLY unique & verified records.
   */
  validateAndIngest(rawRecord, options = {}) {
    const start = performance.now();
    const mergedOpts = { ...this.defaultOptions, ...options };
    const result = classifyRecord(rawRecord, this.db.getValidationContext(), mergedOpts);

    let appendedRecord = null;

    if (result.shouldAppend && result.verified) {
      try {
        appendedRecord = this.db.appendVerifiedRecord(result);
      } catch (err) {
        // Secondary atomic guardrail: DB UNIQUE constraint caught a duplicate/conflict race
        if (String(err.message).includes('UNIQUE constraint failed')) {
          const fallbackResult = {
            ...result,
            classification: CLASSIFICATION.EXACT_REDUNDANT,
            isRedundant: true,
            isFalsePositive: false,
            isUnique: false,
            verified: false,
            shouldAppend: false,
            action: 'BLOCK',
            reasons: [...(result.reasons || []), `Database UNIQUE constraint prevented duplicate write (${err.message})`]
          };
          const latencyMs = Number((performance.now() - start).toFixed(3));
          const auditUuid = this.db.logAudit({ rawRecord, result: fallbackResult, latencyMs });
          return { ...fallbackResult, latencyMs, auditUuid, appendedRecord: null };
        }
        throw err;
      }
    }

    const latencyMs = Number((performance.now() - start).toFixed(3));
    const auditUuid = this.db.logAudit({ rawRecord, result, latencyMs });

    return {
      ...result,
      matchedRecordId: result.matchedRecordId,
      latencyMs,
      auditUuid,
      appendedRecord
    };
  }

  /**
   * Processes a batch of records, catching both DB duplicates and intra-batch duplicates.
   */
  ingestBatch(rawRecords, options = {}) {
    if (!Array.isArray(rawRecords)) {
      throw new Error('Batch payload must be an array of records');
    }

    const results = [];
    const summary = {
      total: rawRecords.length,
      appended: 0,
      unique: 0,
      falsePositiveCleared: 0,
      exactRedundantBlocked: 0,
      nearRedundantBlocked: 0,
      invalidRejected: 0,
      bytesSaved: 0
    };

    for (let i = 0; i < rawRecords.length; i++) {
      const item = rawRecords[i];
      const res = this.validateAndIngest(item, options);
      const itemBytes = Buffer.byteLength(JSON.stringify(item ?? null), 'utf8');

      if (res.shouldAppend && res.appendedRecord) {
        summary.appended++;
        if (res.classification === CLASSIFICATION.UNIQUE) summary.unique++;
        if (res.classification === CLASSIFICATION.FALSE_POSITIVE) summary.falsePositiveCleared++;
      } else {
        summary.bytesSaved += itemBytes;
        if (res.classification === CLASSIFICATION.EXACT_REDUNDANT) summary.exactRedundantBlocked++;
        else if (res.classification === CLASSIFICATION.NEAR_REDUNDANT) summary.nearRedundantBlocked++;
        else summary.invalidRejected++;
      }

      results.push({ index: i, ...res });
    }

    return { summary, results };
  }

  /**
   * Cleanses any unprocessed legacy staging records and audits existing cloud_records
   * to remove redundancy and compact storage.
   */
  compactAndCleanDatabase(options = {}) {
    const start = performance.now();
    const mergedOpts = { ...this.defaultOptions, ...options };

    // Phase 1: Drain & deduplicate legacy staging records into verified cloud_records
    const legacyRows = this.db.getUnprocessedLegacyRecords();
    const legacyReport = {
      scanned: legacyRows.length,
      migratedVerified: 0,
      falsePositivesPreserved: 0,
      duplicatesRemoved: 0,
      invalidRemoved: 0,
      bytesReclaimed: 0
    };

    const processedIds = [];
    for (const row of legacyRows) {
      let parsed;
      try {
        parsed = JSON.parse(row.raw_payload_json);
      } catch {
        parsed = null;
      }
      const res = this.validateAndIngest(parsed, mergedOpts);
      processedIds.push(row.id);

      if (res.shouldAppend && res.appendedRecord) {
        legacyReport.migratedVerified++;
        if (res.classification === CLASSIFICATION.FALSE_POSITIVE) {
          legacyReport.falsePositivesPreserved++;
        }
      } else {
        legacyReport.bytesReclaimed += row.payload_bytes;
        if ([CLASSIFICATION.EXACT_REDUNDANT, CLASSIFICATION.NEAR_REDUNDANT].includes(res.classification)) {
          legacyReport.duplicatesRemoved++;
        } else {
          legacyReport.invalidRemoved++;
        }
      }
    }
    this.db.markLegacyProcessed(processedIds);

    // Phase 2: Self-audit existing cloud_records chronologically for near-redundancy under current rules
    const existingRows = this.db.records.slice();
    const virtualContext = {
      records: [],
      byHash: new Map(),
      byExternalId: new Map(),
      byBlockingKey: new Map()
    };

    const redundantIdsToDelete = [];
    let selfAuditBytesReclaimed = 0;

    for (const rec of existingRows) {
      const check = classifyRecord(rec.raw, virtualContext, mergedOpts);
      if (check.isRedundant || check.classification === CLASSIFICATION.INVALID) {
        redundantIdsToDelete.push(rec.id);
        selfAuditBytesReclaimed += rec.payloadBytes || 0;
        this.db.logAudit({
          rawRecord: rec.raw,
          result: check,
          actionOverride: 'PURGED'
        });
      } else {
        virtualContext.records.push(rec);
        if (!virtualContext.byHash.has(rec.contentHash)) {
          virtualContext.byHash.set(rec.contentHash, rec);
        }
        if (rec.externalId) {
          virtualContext.byExternalId.set(rec.externalId.toLowerCase(), rec);
        }
        for (const bk of rec.blockingKeys) {
          if (!virtualContext.byBlockingKey.has(bk)) {
            virtualContext.byBlockingKey.set(bk, []);
          }
          virtualContext.byBlockingKey.get(bk).push(rec);
        }
      }
    }

    const purgedFromCloud = this.db.deleteCloudRecordsByIds(redundantIdsToDelete);

    const latencyMs = Number((performance.now() - start).toFixed(3));
    return {
      latencyMs,
      legacyMigration: legacyReport,
      cloudSelfAudit: {
        scanned: existingRows.length,
        redundantPurged: purgedFromCloud,
        bytesReclaimed: selfAuditBytesReclaimed
      },
      totalRedundantRemoved: legacyReport.duplicatesRemoved + purgedFromCloud,
      totalBytesReclaimed: legacyReport.bytesReclaimed + selfAuditBytesReclaimed,
      metricsAfterCompaction: this.db.getMetrics()
    };
  }
}

module.exports = { RedundancyRemovalPipeline };
