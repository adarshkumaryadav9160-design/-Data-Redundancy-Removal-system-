/**
 * Computes Jaccard similarity between two arrays/sets of tokens.
 */
function jaccardSimilarity(tokensA, tokensB) {
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Computes normalized Levenshtein similarity in [0, 1] using O(min(m, n)) memory.
 */
function levenshteinSimilarity(a, b) {
  const s1 = a || '';
  const s2 = b || '';
  if (s1 === s2) return 1;
  if (!s1.length || !s2.length) return 0;

  // Ensure s2 is the shorter string for minimal memory footprint
  const [longStr, shortStr] = s1.length >= s2.length ? [s1, s2] : [s2, s1];
  const m = longStr.length;
  const n = shortStr.length;

  // Cap very long comparisons by sampling prefix+suffix if strings exceed 1000 chars
  if (m > 1000) {
    return diceBigramSimilarity(longStr, shortStr);
  }

  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ch1 = longStr.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ch1 === shortStr.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
    }
    [prev, curr] = [curr, prev];
  }

  const distance = prev[n];
  return 1 - distance / Math.max(m, n);
}

/**
 * Computes Sørensen–Dice coefficient on character bigrams.
 */
function diceBigramSimilarity(a, b) {
  const s1 = a || '';
  const s2 = b || '';
  if (s1 === s2) return 1;
  if (s1.length < 2 || s2.length < 2) return 0;

  const bigramsA = new Map();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2);
    bigramsA.set(bg, (bigramsA.get(bg) || 0) + 1);
  }

  let matches = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2);
    const count = bigramsA.get(bg) || 0;
    if (count > 0) {
      matches++;
      bigramsA.set(bg, count - 1);
    }
  }

  return (2 * matches) / (s1.length - 1 + (s2.length - 1));
}

/**
 * Computes multi-signal similarity between two normalized records.
 */
function computeRecordSimilarity(recA, recB) {
  const titleLev = (recA.normalizedTitle || recB.normalizedTitle)
    ? levenshteinSimilarity(recA.normalizedTitle, recB.normalizedTitle)
    : 1;
  const titleDice = (recA.normalizedTitle || recB.normalizedTitle)
    ? diceBigramSimilarity(recA.normalizedTitle, recB.normalizedTitle)
    : 1;
  const titleScore = Math.max(titleLev, titleDice);

  const contentLev = (recA.normalizedContent || recB.normalizedContent)
    ? levenshteinSimilarity(recA.normalizedContent, recB.normalizedContent)
    : 1;
  const contentDice = (recA.normalizedContent || recB.normalizedContent)
    ? diceBigramSimilarity(recA.normalizedContent, recB.normalizedContent)
    : 1;
  const contentScore = (contentLev + contentDice) / 2;

  const jaccardScore = jaccardSimilarity(recA.tokens, recB.tokens);
  const combinedLev = levenshteinSimilarity(recA.combinedText, recB.combinedText);

  // Weighted composite similarity
  const hasTitle = Boolean(recA.normalizedTitle || recB.normalizedTitle);
  const hasContent = Boolean(recA.normalizedContent || recB.normalizedContent);

  let overall = 0;
  if (hasTitle && hasContent) {
    overall = 0.35 * titleScore + 0.35 * contentScore + 0.20 * jaccardScore + 0.10 * combinedLev;
  } else if (hasTitle) {
    overall = 0.60 * titleScore + 0.25 * jaccardScore + 0.15 * combinedLev;
  } else {
    overall = 0.55 * contentScore + 0.30 * jaccardScore + 0.15 * combinedLev;
  }

  return {
    overall: Number(overall.toFixed(4)),
    titleScore: Number(titleScore.toFixed(4)),
    contentScore: Number(contentScore.toFixed(4)),
    jaccardScore: Number(jaccardScore.toFixed(4)),
    levenshteinScore: Number(combinedLev.toFixed(4))
  };
}

module.exports = {
  jaccardSimilarity,
  levenshteinSimilarity,
  diceBigramSimilarity,
  computeRecordSimilarity
};
