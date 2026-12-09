const { normalizeRecord } = require('./normalizer');
const { computeRecordSimilarity } = require('./similarity');

const CLASSIFICATION = Object.freeze({
  UNIQUE: 'UNIQUE',
  EXACT_REDUNDANT: 'EXACT_REDUNDANT',
  NEAR_REDUNDANT: 'NEAR_REDUNDANT',
  FALSE_POSITIVE: 'FALSE_POSITIVE',
  CONFLICT_INVALID: 'CONFLICT_INVALID',
  INVALID: 'INVALID'
});

const DEFAULT_OPTIONS = Object.freeze({
  candidateThreshold: 0.62,
  nearDuplicateThreshold: 0.82,
  replayWindowMs: 5 * 60 * 1000 // 5 minutes
});

/**
 * Validates raw record structure and field formats before deduplication.
 */
function validateSchema(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['Payload must be a JSON object'] };
  }

  const title = raw.title !== undefined ? String(raw.title).trim() : (raw.name !== undefined ? String(raw.name).trim() : '');
  const contentRaw = raw.content ?? raw.description ?? raw.payload ?? '';
  const contentStr = typeof contentRaw === 'object' && contentRaw !== null ? JSON.stringify(contentRaw) : String(contentRaw || '').trim();

  if (!title && !contentStr) {
    errors.push('At least one of "title" (or "name") or "content" (or "description") must be non-empty');
  }

  if (raw.email !== undefined && raw.email !== null && String(raw.email).trim() !== '') {
    const emailStr = String(raw.email).trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailStr)) {
      errors.push(`Invalid email format: "${emailStr}"`);
    }
  }

  const rawAmount = raw.amount !== undefined ? raw.amount : raw.value;
  if (rawAmount !== undefined && rawAmount !== null && String(rawAmount).trim() !== '') {
    const parsed = Number(String(rawAmount).replace(/[$,\s]/g, ''));
    if (!Number.isFinite(parsed)) {
      errors.push(`Invalid numeric amount/value: "${rawAmount}"`);
    }
  }

  if (raw.timestamp !== undefined && raw.timestamp !== null && String(raw.timestamp).trim() !== '') {
    const ms = Date.parse(raw.timestamp);
    if (!Number.isFinite(ms)) {
      errors.push(`Invalid timestamp: "${raw.timestamp}"`);
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Checks discriminating attributes between an incoming normalized record and an existing candidate.
 * Returns an array of human-readable conflict descriptions that prove the records are distinct.
 */
function findDiscriminatingConflicts(incoming, existing, options = DEFAULT_OPTIONS) {
  const conflicts = [];

  if (incoming.externalId && existing.externalId &&
      incoming.externalId.toLowerCase() !== existing.externalId.toLowerCase()) {
    conflicts.push(`Distinct external_id ("${incoming.externalId}" vs "${existing.externalId}")`);
  }

  if (incoming.email && existing.email && incoming.email !== existing.email) {
    conflicts.push(`Distinct email ("${incoming.email}" vs "${existing.email}")`);
  }

  if (incoming.entityType !== existing.entityType) {
    conflicts.push(`Distinct entity_type ("${incoming.entityType}" vs "${existing.entityType}")`);
  }

  if (incoming.category && existing.category && incoming.category !== existing.category) {
    conflicts.push(`Distinct category ("${incoming.category}" vs "${existing.category}")`);
  }

  if (incoming.amount !== null && existing.amount !== null &&
      Math.abs(incoming.amount - existing.amount) > 0.001) {
    conflicts.push(`Distinct numeric amount (${incoming.amount} vs ${existing.amount})`);
  }

  // Compare numeric/code tokens (e.g. server-01 vs server-02, room 104 vs room 204)
  const incNums = incoming.numericTokens || [];
  const extNums = existing.numericTokens || [];
  if (incNums.length > 0 && extNums.length > 0) {
    const sameNums = incNums.length === extNums.length && incNums.every((v, i) => v === extNums[i]);
    if (!sameNums) {
      conflicts.push(`Distinct numeric/code identifiers ([${incNums.join(', ')}] vs [${extNums.join(', ')}])`);
    }
  }

  // Compare shared metadata attributes
  const metaA = incoming.metadata || {};
  const metaB = existing.metadata || {};
  for (const key of Object.keys(metaA)) {
    if (Object.prototype.hasOwnProperty.call(metaB, key)) {
      const valA = JSON.stringify(metaA[key]);
      const valB = JSON.stringify(metaB[key]);
      if (valA !== valB) {
        conflicts.push(`Distinct metadata.${key} (${valA} vs ${valB})`);
      }
    }
  }

  // Temporal separation check for time-sensitive event/transaction records
  const timeSensitive = ['transaction', 'telemetry', 'event', 'log', 'metric'].includes(incoming.entityType);
  if (timeSensitive && incoming.timestamp && existing.timestamp) {
    const diffMs = Math.abs(Date.parse(incoming.timestamp) - Date.parse(existing.timestamp));
    if (diffMs > (options.replayWindowMs ?? DEFAULT_OPTIONS.replayWindowMs)) {
      conflicts.push(`Timestamps separated by ${Math.round(diffMs / 1000)}s (outside replay window)`);
    }
  }

  return conflicts;
}

/**
 * Classifies a single incoming record against existing normalized records in the store.
 *
 * @param {object} rawRecord - Raw incoming record payload
 * @param {object} context - Lookup context: { records: NormalizedExisting[], byHash: Map, byExternalId: Map }
 * @param {object} userOptions - Optional threshold overrides
 * @returns {object} Detailed classification result
 */
function classifyRecord(rawRecord, context = {}, userOptions = {}) {
  const options = { ...DEFAULT_OPTIONS, ...userOptions };
  const schemaCheck = validateSchema(rawRecord);

  if (!schemaCheck.valid) {
    return {
      classification: CLASSIFICATION.INVALID,
      isRedundant: false,
      isFalsePositive: false,
      isUnique: false,
      verified: false,
      shouldAppend: false,
      action: 'REJECT',
      confidence: 1.0,
      similarity: null,
      matchedRecordId: null,
      reasons: schemaCheck.errors,
      normalized: null
    };
  }

  const normalized = normalizeRecord(rawRecord);
  const byHash = context.byHash || new Map();
  const byExternalId = context.byExternalId || new Map();
  const existingRecords = context.records || [];

  // 1. Check external_id collision first
  if (normalized.externalId) {
    const extMatch = byExternalId.get(normalized.externalId.toLowerCase());
    if (extMatch) {
      if (extMatch.contentHash === normalized.contentHash) {
        return {
          classification: CLASSIFICATION.EXACT_REDUNDANT,
          isRedundant: true,
          isFalsePositive: false,
          isUnique: false,
          verified: false,
          shouldAppend: false,
          action: 'BLOCK',
          confidence: 1.0,
          similarity: { overall: 1, titleScore: 1, contentScore: 1, jaccardScore: 1, levenshteinScore: 1 },
          matchedRecordId: extMatch.id ?? null,
          reasons: [`Exact duplicate of existing record (matching external_id "${normalized.externalId}" and identical canonical content hash)`],
          normalized
        };
      }

      const sim = computeRecordSimilarity(normalized, extMatch);
      if (sim.overall >= options.nearDuplicateThreshold) {
        return {
          classification: CLASSIFICATION.NEAR_REDUNDANT,
          isRedundant: true,
          isFalsePositive: false,
          isUnique: false,
          verified: false,
          shouldAppend: false,
          action: 'BLOCK',
          confidence: Number(sim.overall.toFixed(4)),
          similarity: sim,
          matchedRecordId: extMatch.id ?? null,
          reasons: [`Near-duplicate replay on existing external_id "${normalized.externalId}" (similarity ${(sim.overall * 100).toFixed(1)}%)`],
          normalized
        };
      }

      return {
        classification: CLASSIFICATION.CONFLICT_INVALID,
        isRedundant: false,
        isFalsePositive: false,
        isUnique: false,
        verified: false,
        shouldAppend: false,
        action: 'REJECT',
        confidence: 0.98,
        similarity: sim,
        matchedRecordId: extMatch.id ?? null,
        reasons: [`Primary ID integrity conflict: external_id "${normalized.externalId}" already exists with materially different content (similarity ${(sim.overall * 100).toFixed(1)}%)`],
        normalized
      };
    }
  }

  // 2. Check exact canonical contentHash match
  const hashMatch = byHash.get(normalized.contentHash);
  if (hashMatch) {
    const conflicts = findDiscriminatingConflicts(normalized, hashMatch, options);
    // Only treat an exact hash match as a false positive when explicit external_ids differ or temporal separation applies
    const strongHashOverride = conflicts.some((c) =>
      c.startsWith('Distinct external_id') || c.startsWith('Timestamps separated')
    );

    if (strongHashOverride) {
      return {
        classification: CLASSIFICATION.FALSE_POSITIVE,
        isRedundant: false,
        isFalsePositive: true,
        isUnique: false,
        verified: true,
        shouldAppend: true,
        action: 'APPEND',
        confidence: 0.94,
        similarity: { overall: 1, titleScore: 1, contentScore: 1, jaccardScore: 1, levenshteinScore: 1 },
        matchedRecordId: hashMatch.id ?? null,
        reasons: [
          'Candidate exact content-hash collision resolved as FALSE POSITIVE',
          ...conflicts
        ],
        normalized
      };
    }

    return {
      classification: CLASSIFICATION.EXACT_REDUNDANT,
      isRedundant: true,
      isFalsePositive: false,
      isUnique: false,
      verified: false,
      shouldAppend: false,
      action: 'BLOCK',
      confidence: 1.0,
      similarity: { overall: 1, titleScore: 1, contentScore: 1, jaccardScore: 1, levenshteinScore: 1 },
      matchedRecordId: hashMatch.id ?? null,
      reasons: ['Canonical SHA-256 content hash matches existing record verbatim'],
      normalized
    };
  }

  // 3. Candidate retrieval using blocking keys (with full fallback when candidate pool is small)
  let candidates = [];
  if (context.byBlockingKey && existingRecords.length > 150) {
    const seenIds = new Set();
    for (const bk of normalized.blockingKeys) {
      const bucket = context.byBlockingKey.get(bk) || [];
      for (const rec of bucket) {
        const key = rec.id ?? rec.contentHash;
        if (!seenIds.has(key)) {
          seenIds.add(key);
          candidates.push(rec);
        }
      }
    }
  } else {
    candidates = existingRecords;
  }

  let bestMatch = null;
  let bestScore = null;

  for (const candidate of candidates) {
    const score = computeRecordSimilarity(normalized, candidate);
    if (!bestScore || score.overall > bestScore.overall) {
      bestScore = score;
      bestMatch = candidate;
    }
  }

  if (!bestMatch || bestScore.overall < options.candidateThreshold) {
    return {
      classification: CLASSIFICATION.UNIQUE,
      isRedundant: false,
      isFalsePositive: false,
      isUnique: true,
      verified: true,
      shouldAppend: true,
      action: 'APPEND',
      confidence: bestScore ? Number((1 - bestScore.overall).toFixed(4)) : 1.0,
      similarity: bestScore,
      matchedRecordId: bestMatch ? (bestMatch.id ?? null) : null,
      reasons: [
        bestScore
          ? `Verified unique against ${existingRecords.length} existing record(s) (max similarity ${(bestScore.overall * 100).toFixed(1)}% < ${(options.candidateThreshold * 100).toFixed(0)}% threshold)`
          : 'Verified unique (first record in database)'
      ],
      normalized
    };
  }

  // 4. Candidate flagged (similarity >= candidateThreshold) -> Disambiguate Redundant vs False Positive
  const conflicts = findDiscriminatingConflicts(normalized, bestMatch, options);

  if (conflicts.length > 0) {
    return {
      classification: CLASSIFICATION.FALSE_POSITIVE,
      isRedundant: false,
      isFalsePositive: true,
      isUnique: false,
      verified: true,
      shouldAppend: true,
      action: 'APPEND',
      confidence: Number(Math.min(0.99, 0.75 + 0.08 * conflicts.length).toFixed(4)),
      similarity: bestScore,
      matchedRecordId: bestMatch.id ?? null,
      reasons: [
        `Candidate similarity check flagged (${(bestScore.overall * 100).toFixed(1)}% >= ${(options.candidateThreshold * 100).toFixed(0)}%), disambiguated as FALSE POSITIVE`,
        ...conflicts
      ],
      normalized
    };
  }

  if (bestScore.overall >= options.nearDuplicateThreshold ||
      (bestScore.titleScore >= 0.90 && (!normalized.email || normalized.email === bestMatch.email))) {
    return {
      classification: CLASSIFICATION.NEAR_REDUNDANT,
      isRedundant: true,
      isFalsePositive: false,
      isUnique: false,
      verified: false,
      shouldAppend: false,
      action: 'BLOCK',
      confidence: Number(bestScore.overall.toFixed(4)),
      similarity: bestScore,
      matchedRecordId: bestMatch.id ?? null,
      reasons: [
        `Near-redundant match (${(bestScore.overall * 100).toFixed(1)}% similarity, title ${(bestScore.titleScore * 100).toFixed(1)}%, content ${(bestScore.contentScore * 100).toFixed(1)}%) with zero discriminating conflicts`
      ],
      normalized
    };
  }

  // Moderate similarity (between candidateThreshold and nearDuplicateThreshold) with distinct body text
  return {
    classification: CLASSIFICATION.FALSE_POSITIVE,
    isRedundant: false,
    isFalsePositive: true,
    isUnique: false,
    verified: true,
    shouldAppend: true,
    action: 'APPEND',
    confidence: Number((1 - bestScore.contentScore * 0.3).toFixed(4)),
    similarity: bestScore,
    matchedRecordId: bestMatch.id ?? null,
    reasons: [
      `Moderate candidate overlap (${(bestScore.overall * 100).toFixed(1)}%) with insufficient content equivalence (${(bestScore.contentScore * 100).toFixed(1)}%) — cleared as FALSE POSITIVE`
    ],
    normalized
  };
}

module.exports = {
  CLASSIFICATION,
  DEFAULT_OPTIONS,
  validateSchema,
  findDiscriminatingConflicts,
  classifyRecord
};
