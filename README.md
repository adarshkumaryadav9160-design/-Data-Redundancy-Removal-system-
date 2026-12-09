# Data Redundancy Removal System

An end-to-end **Data Redundancy Removal System** that validates incoming data against an append-only Cloud Database (backed by SQLite via Node.js built-in `node:sqlite`), classifies entries as **Unique**, **Redundant** (`EXACT_REDUNDANT` / `NEAR_REDUNDANT`), **False Positive** (`FALSE_POSITIVE`), or **Invalid** (`INVALID` / `CONFLICT_INVALID`), prevents duplicate writes, appends only verified unique/non-duplicate records, and compacts legacy datasets to maintain database accuracy and efficiency.

## Architecture & Classification Pipeline

```
Incoming Record
  │
  ▼
[1. Schema & Integrity Check] ──(missing fields / bad email/date/amount)──▶ INVALID (REJECT)
  │
  ▼
[2. Canonical Normalization & SHA-256 Fingerprinting]
  │  (case/whitespace/punctuation folding, sorted JSON metadata, blocking keys)
  │
  ├──▶ External ID match with mutated payload ───────────────────────────▶ CONFLICT_INVALID (REJECT)
  ├──▶ Exact hash / ID match (no strong discriminator override) ──────────▶ EXACT_REDUNDANT (BLOCK)
  │
  ▼
[3. Candidate Similarity Scoring] (Levenshtein + Dice Bigrams + Jaccard Tokens)
  │
  ├──▶ Similarity < 62% ──────────────────────────────────────────────────▶ UNIQUE (APPEND)
  │
  └──▶ Similarity ≥ 62% ──▶ [4. False-Positive Disambiguation]
                              │
                              ├── Discriminating conflict found?
                              │   (distinct external_id, email, amount,
                              │    numeric/code tokens like node-01 vs node-02,
                              │    metadata keys, or outside replay window)
                              │     YES ──▶ FALSE_POSITIVE (VERIFIED → APPEND)
                              │     NO  ──▶ NEAR_REDUNDANT (BLOCK)
```

## Key Features

- **Redundant vs. False-Positive Disambiguation**: Avoids over-aggressive deduplication by verifying discriminating attributes (`external_id`, `email`, `amount`, numeric/code tokens like `worker-node-01` vs `worker-node-02`, metadata attributes, and event timestamp windows) before blocking candidate matches.
- **Atomic Cloud Database Guardrails**: Enforces `UNIQUE` SQLite constraints on `strict_fingerprint` and `external_id`, plus `CHECK (verified = 1)` and `CHECK (classification IN ('UNIQUE', 'FALSE_POSITIVE'))`, guaranteeing duplicates cannot enter `cloud_records`.
- **Append-Only Verified Ledger + Audit Log**: Every decision (`APPEND`, `BLOCK`, `REJECT`, `PURGED`) is logged in `validation_audit_log` with similarity breakdowns, latency, and human-readable reasons.
- **Retroactive Compaction & Cleansing**: `compactAndCleanDatabase()` drains legacy uncleaned staging records (`legacy_staging_records`), audits existing `cloud_records`, removes redundancies, preserves false positives, and vacuums storage.
- **Interactive Web Dashboard & CLI**: Includes a zero-dependency web console (`http://127.0.0.1:3456`) and CLI runner.

## Quick Start

Requires **Node.js 24+** (uses built-in `node:sqlite` and `node:test`, zero external `npm` dependencies needed).

### Run Automated Tests
```bash
npm test
```
*(On Windows PowerShell where `npm.ps1` execution policy is restricted, run `npm.cmd test` or `node --test tests/*.test.js`.)*

### Run End-to-End CLI Benchmark Demo
```bash
node src/cli.js demo
```

### Start the Web Dashboard & REST API
```bash
node src/server.js
```
Open `http://127.0.0.1:3456` in your browser.

## REST API Endpoints

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/health` | Health & DB integrity status |
| `GET` | `/api/metrics` | Accuracy, redundancy prevention %, bytes saved, and latency metrics |
| `GET` | `/api/records` | Query verified records in `cloud_records` |
| `GET` | `/api/audit` | Query `validation_audit_log` decisions |
| `POST` | `/api/validate` | Dry-run classify a record without mutating the DB |
| `POST` | `/api/ingest` | Validate & append a single record if unique/verified |
| `POST` | `/api/ingest/batch` | Validate & ingest a batch (catches intra-batch duplicates) |
| `POST` | `/api/legacy/stage` | Stage unchecked legacy data into `legacy_staging_records` |
| `POST` | `/api/compact` | Deduplicate staged/existing data and compact storage |
| `POST` | `/api/demo/seed` | Run the 11-case sample stream into the DB |
| `POST` | `/api/reset` | Reset all database tables |
