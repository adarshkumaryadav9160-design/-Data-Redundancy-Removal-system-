const crypto = require('node:crypto');

/**
 * Normalizes a string by trimming, collapsing whitespace, lowercasing,
 * and stripping non-essential punctuation while preserving alphanumeric tokens.
 */
function normalizeText(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\p{L}\p{N}\s@.+-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes email addresses (lowercased, trimmed; strips Gmail-style dot/plus aliases optionally if strict).
 */
function normalizeEmail(email) {
  if (!email) return '';
  return String(email).trim().toLowerCase();
}

/**
 * Recursively sorts object keys so canonical JSON hashing is deterministic.
 */
function canonicalizeValue(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      const val = value[key];
      if (val !== undefined) {
        sorted[key] = canonicalizeValue(val);
      }
    }
    return sorted;
  }
  if (typeof value === 'string') return normalizeText(value);
  return value;
}

/**
 * Extracts discriminating numeric and code tokens (e.g. "node-01", "104", "v2")
 * so near-identical strings differing only in IDs/numbers can be caught as false positives.
 */
function extractNumericAndCodeTokens(text) {
  if (!text) return [];
  const raw = String(text).toLowerCase();
  const matches = raw.match(/\b(?:[a-z]*\d+[a-z\d-]*|\d+(?:\.\d+)?)\b/g);
  return matches ? [...new Set(matches)].sort() : [];
}

/**
 * Tokenizes normalized text into unique words/tokens (excluding trivial stopwords when helpful).
 */
function tokenize(text) {
  const norm = normalizeText(text);
  if (!norm) return [];
  return norm.split(' ').filter(Boolean);
}

/**
 * Builds a normalized representation of an incoming data entry.
 */
function normalizeRecord(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const entityType = normalizeText(raw.entity_type || raw.entityType || 'record') || 'record';
  const externalId = raw.external_id !== undefined && raw.external_id !== null
    ? String(raw.external_id).trim()
    : (raw.externalId !== undefined && raw.externalId !== null ? String(raw.externalId).trim() : '');
  const title = raw.title !== undefined ? String(raw.title).trim() : (raw.name !== undefined ? String(raw.name).trim() : '');
  const email = normalizeEmail(raw.email || '');
  const category = normalizeText(raw.category || '');
  const contentRaw = raw.content ?? raw.description ?? raw.payload ?? '';
  const contentStr = typeof contentRaw === 'object' ? JSON.stringify(canonicalizeValue(contentRaw)) : String(contentRaw);

  let amount = null;
  if (raw.amount !== undefined && raw.amount !== null && raw.amount !== '') {
    const parsed = Number(String(raw.amount).replace(/[$,\s]/g, ''));
    if (Number.isFinite(parsed)) amount = Number(parsed.toFixed(4));
  } else if (raw.value !== undefined && raw.value !== null && raw.value !== '') {
    const parsed = Number(String(raw.value).replace(/[$,\s]/g, ''));
    if (Number.isFinite(parsed)) amount = Number(parsed.toFixed(4));
  }

  let timestamp = null;
  if (raw.timestamp) {
    const ms = Date.parse(raw.timestamp);
    if (Number.isFinite(ms)) timestamp = new Date(ms).toISOString();
  }

  const metadata = raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
    ? canonicalizeValue(raw.metadata)
    : {};

  const normalizedTitle = normalizeText(title);
  const normalizedContent = normalizeText(contentStr);
  const combinedText = [normalizedTitle, normalizedContent].filter(Boolean).join(' ').trim();

  // Canonical payload used for exact content deduplication (ignores volatile ingestion timestamp if identical payload,
  // unless timestamp is explicitly part of an event's identity).
  const canonicalCore = canonicalizeValue({
    entity_type: entityType,
    title: normalizedTitle,
    email,
    category,
    content: normalizedContent,
    amount,
    metadata
  });

  const canonicalJson = JSON.stringify(canonicalCore);
  const contentHash = crypto.createHash('sha256').update(canonicalJson).digest('hex');

  // Strict fingerprint includes externalId and timestamp when present for DB-level append safety.
  const strictFingerprint = crypto
    .createHash('sha256')
    .update(JSON.stringify({
      externalId: externalId.toLowerCase(),
      contentHash,
      timestamp: timestamp || ''
    }))
    .digest('hex');

  // Blocking key helps narrow candidate comparisons efficiently in larger datasets.
  const tokens = tokenize(combinedText);
  const blockingKeys = new Set();
  if (email) blockingKeys.add(`email:${email}`);
  if (externalId) blockingKeys.add(`ext:${externalId.toLowerCase()}`);
  if (normalizedTitle) blockingKeys.add(`title:${normalizedTitle.slice(0, 12)}`);
  for (const tok of tokens.slice(0, 5)) {
    if (tok.length >= 3) blockingKeys.add(`tok:${tok}`);
  }
  if (category) blockingKeys.add(`cat:${category}`);

  return {
    raw,
    entityType,
    externalId,
    title,
    normalizedTitle,
    email,
    category,
    content: contentStr,
    normalizedContent,
    combinedText,
    amount,
    timestamp,
    metadata,
    tokens,
    numericTokens: extractNumericAndCodeTokens(`${title} ${contentStr}`),
    canonicalJson,
    contentHash,
    strictFingerprint,
    blockingKeys: [...blockingKeys]
  };
}

module.exports = {
  normalizeText,
  normalizeEmail,
  canonicalizeValue,
  extractNumericAndCodeTokens,
  tokenize,
  normalizeRecord
};
