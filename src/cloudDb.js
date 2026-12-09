const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { normalizeRecord } = require('./normalizer');

/**
 * Append-only Cloud Database Store backed by SQLite with atomic uniqueness constraints,
 * in-memory index caching for fast validation lookups, audit logging, and compaction.
 */
class CloudDatabase {
  constructor(dbPath = path.join(process.cwd(), 'data', 'cloud_db.sqlite')) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this._initSchema();
    this._rebuildMemoryIndexes();
  }

  _initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS cloud_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        record_uuid TEXT NOT NULL UNIQUE,
        external_id TEXT,
        entity_type TEXT NOT NULL DEFAULT 'record',
        title TEXT NOT NULL,
        email TEXT,
        category TEXT,
        content TEXT NOT NULL,
        amount REAL,
        event_timestamp TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        content_hash TEXT NOT NULL,
        strict_fingerprint TEXT NOT NULL UNIQUE,
        classification TEXT NOT NULL CHECK (classification IN ('UNIQUE', 'FALSE_POSITIVE')),
        verified INTEGER NOT NULL DEFAULT 1 CHECK (verified = 1),
        payload_bytes INTEGER NOT NULL DEFAULT 0,
        appended_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cloud_content_hash ON cloud_records(content_hash);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_external_id
        ON cloud_records(lower(external_id))
        WHERE external_id IS NOT NULL AND external_id != '';

      CREATE TABLE IF NOT EXISTS validation_audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        audit_uuid TEXT NOT NULL UNIQUE,
        incoming_title TEXT,
        incoming_external_id TEXT,
        classification TEXT NOT NULL,
        action TEXT NOT NULL,
        confidence REAL NOT NULL,
        similarity_score REAL,
        matched_record_id INTEGER,
        reasons_json TEXT NOT NULL,
        raw_payload_json TEXT NOT NULL,
        payload_bytes INTEGER NOT NULL DEFAULT 0,
        latency_ms REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_classification ON validation_audit_log(classification);
      CREATE INDEX IF NOT EXISTS idx_audit_created_at ON validation_audit_log(created_at);

      CREATE TABLE IF NOT EXISTS legacy_staging_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        raw_payload_json TEXT NOT NULL,
        payload_bytes INTEGER NOT NULL DEFAULT 0,
        ingested_at TEXT NOT NULL,
        processed INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  _rowToNormalized(row) {
    let metadata = {};
    try {
      metadata = JSON.parse(row.metadata_json || '{}');
    } catch {
      metadata = {};
    }
    const norm = normalizeRecord({
      external_id: row.external_id || undefined,
      entity_type: row.entity_type,
      title: row.title,
      email: row.email || undefined,
      category: row.category || undefined,
      content: row.content,
      amount: row.amount,
      timestamp: row.event_timestamp || undefined,
      metadata
    });
    return {
      ...norm,
      id: row.id,
      recordUuid: row.record_uuid,
      classification: row.classification,
      appendedAt: row.appended_at,
      payloadBytes: row.payload_bytes
    };
  }

  _rebuildMemoryIndexes() {
    const rows = this.db.prepare('SELECT * FROM cloud_records ORDER BY id ASC').all();
    this.records = [];
    this.byHash = new Map();
    this.byExternalId = new Map();
    this.byBlockingKey = new Map();

    for (const row of rows) {
      this._indexNormalized(this._rowToNormalized(row));
    }
  }

  _indexNormalized(normRecord) {
    this.records.push(normRecord);
    if (!this.byHash.has(normRecord.contentHash)) {
      this.byHash.set(normRecord.contentHash, normRecord);
    }
    if (normRecord.externalId) {
      this.byExternalId.set(normRecord.externalId.toLowerCase(), normRecord);
    }
    for (const bk of normRecord.blockingKeys) {
      if (!this.byBlockingKey.has(bk)) {
        this.byBlockingKey.set(bk, []);
      }
      this.byBlockingKey.get(bk).push(normRecord);
    }
  }

  /**
   * Returns lookup context used by the classifier to validate new data against existing data.
   */
  getValidationContext() {
    return {
      records: this.records,
      byHash: this.byHash,
      byExternalId: this.byExternalId,
      byBlockingKey: this.byBlockingKey
    };
  }

  /**
   * Atomically appends a verified UNIQUE or FALSE_POSITIVE record into cloud_records.
   * DB-level UNIQUE constraints guarantee duplicate writes are rejected even under concurrency.
   */
  appendVerifiedRecord(classificationResult) {
    if (!classificationResult.shouldAppend || !classificationResult.verified) {
      throw new Error(`Refusing to append unverified classification: ${classificationResult.classification}`);
    }
    if (!['UNIQUE', 'FALSE_POSITIVE'].includes(classificationResult.classification)) {
      throw new Error(`Invalid append classification: ${classificationResult.classification}`);
    }

    const n = classificationResult.normalized;
    const recordUuid = crypto.randomUUID();
    const appendedAt = new Date().toISOString();
    const metadataJson = JSON.stringify(n.metadata || {});
    const payloadBytes = Buffer.byteLength(JSON.stringify(n.raw), 'utf8');

    const stmt = this.db.prepare(`
      INSERT INTO cloud_records (
        record_uuid, external_id, entity_type, title, email, category,
        content, amount, event_timestamp, metadata_json,
        content_hash, strict_fingerprint, classification, verified,
        payload_bytes, appended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `);

    const info = stmt.run(
      recordUuid,
      n.externalId || null,
      n.entityType,
      n.title || '(untitled)',
      n.email || null,
      n.category || null,
      n.content || '',
      n.amount,
      n.timestamp || null,
      metadataJson,
      n.contentHash,
      n.strictFingerprint,
      classificationResult.classification,
      payloadBytes,
      appendedAt
    );

    const insertedId = Number(info.lastInsertRowid);
    const indexed = {
      ...n,
      id: insertedId,
      recordUuid,
      classification: classificationResult.classification,
      appendedAt,
      payloadBytes
    };
    this._indexNormalized(indexed);

    return {
      id: insertedId,
      recordUuid,
      appendedAt,
      payloadBytes,
      contentHash: n.contentHash,
      classification: classificationResult.classification
    };
  }

  /**
   * Records every validation decision (append, block, reject, purge) for auditing and metrics.
   */
  logAudit({ rawRecord, result, actionOverride = null, latencyMs = 0 }) {
    const auditUuid = crypto.randomUUID();
    const rawJson = JSON.stringify(rawRecord ?? null);
    const payloadBytes = Buffer.byteLength(rawJson, 'utf8');
    const title = rawRecord && typeof rawRecord === 'object'
      ? String(rawRecord.title || rawRecord.name || '').slice(0, 160)
      : '';
    const externalId = rawRecord && typeof rawRecord === 'object' && (rawRecord.external_id || rawRecord.externalId)
      ? String(rawRecord.external_id || rawRecord.externalId)
      : null;

    this.db.prepare(`
      INSERT INTO validation_audit_log (
        audit_uuid, incoming_title, incoming_external_id,
        classification, action, confidence, similarity_score,
        matched_record_id, reasons_json, raw_payload_json,
        payload_bytes, latency_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      auditUuid,
      title,
      externalId,
      result.classification,
      actionOverride || result.action,
      result.confidence ?? 0,
      result.similarity ? result.similarity.overall : null,
      result.matchedRecordId ?? null,
      JSON.stringify(result.reasons || []),
      rawJson,
      payloadBytes,
      Number(latencyMs.toFixed(3)),
      new Date().toISOString()
    );

    return auditUuid;
  }

  /**
   * Inserts raw unchecked records into legacy_staging_records to simulate an unguarded legacy cloud dump.
   */
  stageLegacyRecords(rawRecords) {
    const stmt = this.db.prepare(`
      INSERT INTO legacy_staging_records (raw_payload_json, payload_bytes, ingested_at, processed)
      VALUES (?, ?, ?, 0)
    `);
    const now = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      for (const rec of rawRecords) {
        const json = JSON.stringify(rec);
        stmt.run(json, Buffer.byteLength(json, 'utf8'), now);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return rawRecords.length;
  }

  getUnprocessedLegacyRecords() {
    return this.db
      .prepare('SELECT * FROM legacy_staging_records WHERE processed = 0 ORDER BY id ASC')
      .all();
  }

  markLegacyProcessed(ids) {
    if (!ids.length) return;
    const stmt = this.db.prepare('UPDATE legacy_staging_records SET processed = 1 WHERE id = ?');
    this.db.exec('BEGIN');
    try {
      for (const id of ids) stmt.run(id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Removes specific redundant record IDs from cloud_records (used during retroactive compaction)
   * and rebuilds memory indexes + VACUUMs storage.
   */
  deleteCloudRecordsByIds(ids) {
    if (!ids.length) return 0;
    const stmt = this.db.prepare('DELETE FROM cloud_records WHERE id = ?');
    let deleted = 0;
    this.db.exec('BEGIN');
    try {
      for (const id of ids) {
        const res = stmt.run(id);
        deleted += Number(res.changes || 0);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this._rebuildMemoryIndexes();
    if (this.dbPath !== ':memory:') {
      this.db.exec('VACUUM');
    }
    return deleted;
  }

  listRecords({ limit = 100, offset = 0, classification = null, search = null } = {}) {
    const clauses = [];
    const params = [];
    if (classification) {
      clauses.push('classification = ?');
      params.push(classification);
    }
    if (search) {
      clauses.push('(lower(title) LIKE ? OR lower(content) LIKE ? OR lower(email) LIKE ? OR lower(external_id) LIKE ?)');
      const q = `%${search.toLowerCase()}%`;
      params.push(q, q, q, q);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM cloud_records ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return rows.map((r) => ({
      ...r,
      metadata: JSON.parse(r.metadata_json || '{}')
    }));
  }

  listAuditLogs({ limit = 100, classification = null } = {}) {
    const where = classification ? 'WHERE classification = ?' : '';
    const params = classification ? [classification, limit] : [limit];
    const rows = this.db
      .prepare(`SELECT * FROM validation_audit_log ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params);
    return rows.map((r) => ({
      ...r,
      reasons: JSON.parse(r.reasons_json || '[]'),
      raw_payload: JSON.parse(r.raw_payload_json || 'null')
    }));
  }

  listLegacyStaging() {
    return this.db
      .prepare('SELECT * FROM legacy_staging_records ORDER BY id DESC LIMIT 200')
      .all()
      .map((r) => ({
        ...r,
        raw_payload: JSON.parse(r.raw_payload_json || 'null')
      }));
  }

  /**
   * Computes database accuracy, integrity, and storage efficiency metrics.
   */
  getMetrics() {
    const totalStored = this.db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(payload_bytes), 0) AS bytes FROM cloud_records').get();
    const auditBreakdown = this.db
      .prepare(`
        SELECT classification, COUNT(*) AS count, COALESCE(SUM(payload_bytes), 0) AS bytes, COALESCE(AVG(latency_ms), 0) AS avg_latency
        FROM validation_audit_log
        GROUP BY classification
      `)
      .all();

    const pendingLegacy = this.db
      .prepare('SELECT COUNT(*) AS c, COALESCE(SUM(payload_bytes), 0) AS bytes FROM legacy_staging_records WHERE processed = 0')
      .get();

    // Verify DB integrity: ensure 0 duplicate strict_fingerprints and 0 unverified records
    const integrityCheck = this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM cloud_records WHERE verified != 1) AS unverified_rows,
        (SELECT COUNT(*) FROM (SELECT strict_fingerprint FROM cloud_records GROUP BY strict_fingerprint HAVING COUNT(*) > 1)) AS duplicate_fingerprints
    `).get();

    const counts = {
      UNIQUE: 0,
      FALSE_POSITIVE: 0,
      EXACT_REDUNDANT: 0,
      NEAR_REDUNDANT: 0,
      CONFLICT_INVALID: 0,
      INVALID: 0
    };
    let bytesSaved = 0;
    let totalProcessed = 0;
    let latencySum = 0;

    for (const row of auditBreakdown) {
      counts[row.classification] = row.count;
      totalProcessed += row.count;
      latencySum += row.avg_latency * row.count;
      if (['EXACT_REDUNDANT', 'NEAR_REDUNDANT', 'CONFLICT_INVALID', 'INVALID'].includes(row.classification)) {
        bytesSaved += row.bytes;
      }
    }

    const totalRedundantBlocked = counts.EXACT_REDUNDANT + counts.NEAR_REDUNDANT;
    const totalAppended = counts.UNIQUE + counts.FALSE_POSITIVE;
    const redundancyRate = totalProcessed > 0
      ? Number(((totalRedundantBlocked / totalProcessed) * 100).toFixed(2))
      : 0;
    const falsePositiveRecoveryRate = (totalRedundantBlocked + counts.FALSE_POSITIVE) > 0
      ? Number(((counts.FALSE_POSITIVE / (totalRedundantBlocked + counts.FALSE_POSITIVE)) * 100).toFixed(2))
      : 0;

    return {
      cloudDatabase: {
        totalStoredRecords: totalStored.c,
        storedBytes: totalStored.bytes,
        uniqueRecords: this.db.prepare("SELECT COUNT(*) AS c FROM cloud_records WHERE classification = 'UNIQUE'").get().c,
        falsePositiveClearedRecords: this.db.prepare("SELECT COUNT(*) AS c FROM cloud_records WHERE classification = 'FALSE_POSITIVE'").get().c,
        integrityVerified: integrityCheck.unverified_rows === 0 && integrityCheck.duplicate_fingerprints === 0,
        unverifiedRows: integrityCheck.unverified_rows,
        duplicateFingerprints: integrityCheck.duplicate_fingerprints
      },
      validationPipeline: {
        totalProcessed,
        totalAppended,
        totalRedundantBlocked,
        totalRejectedInvalid: counts.CONFLICT_INVALID + counts.INVALID,
        breakdown: counts,
        bytesSaved,
        redundancyPreventionRatePct: redundancyRate,
        falsePositiveDisambiguationRatePct: falsePositiveRecoveryRate,
        avgValidationLatencyMs: totalProcessed > 0 ? Number((latencySum / totalProcessed).toFixed(3)) : 0
      },
      legacyStaging: {
        pendingUncheckedCount: pendingLegacy.c,
        pendingUncheckedBytes: pendingLegacy.bytes
      }
    };
  }

  resetAll() {
    this.db.exec(`
      DELETE FROM cloud_records;
      DELETE FROM validation_audit_log;
      DELETE FROM legacy_staging_records;
      DELETE FROM sqlite_sequence;
    `);
    this._rebuildMemoryIndexes();
  }

  close() {
    this.db.close();
  }
}

module.exports = { CloudDatabase };
