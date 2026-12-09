const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { CloudDatabase } = require('./cloudDb');
const { RedundancyRemovalPipeline } = require('./pipeline');
const { SAMPLE_STREAM, LEGACY_DIRTY_DATASET } = require('./sampleData');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function createAppServer({
  dbPath = process.env.CLOUD_DB_PATH || path.join(process.cwd(), 'data', 'cloud_db.sqlite'),
  publicDir = path.join(__dirname, '..', 'public')
} = {}) {
  const db = new CloudDatabase(dbPath);
  const pipeline = new RedundancyRemovalPipeline(db);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        const metrics = db.getMetrics();
        return sendJson(res, 200, {
          status: 'ok',
          integrityVerified: metrics.cloudDatabase.integrityVerified,
          storedRecords: metrics.cloudDatabase.totalStoredRecords
        });
      }

      if (req.method === 'GET' && pathname === '/api/metrics') {
        return sendJson(res, 200, db.getMetrics());
      }

      if (req.method === 'GET' && pathname === '/api/records') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
        const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
        const classification = url.searchParams.get('classification') || null;
        const search = url.searchParams.get('search') || null;
        return sendJson(res, 200, {
          records: db.listRecords({ limit, offset, classification, search })
        });
      }

      if (req.method === 'GET' && pathname === '/api/audit') {
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
        const classification = url.searchParams.get('classification') || null;
        return sendJson(res, 200, {
          logs: db.listAuditLogs({ limit, classification })
        });
      }

      if (req.method === 'GET' && pathname === '/api/samples') {
        return sendJson(res, 200, {
          sampleStream: SAMPLE_STREAM,
          legacyDirtyDataset: LEGACY_DIRTY_DATASET
        });
      }

      if (req.method === 'GET' && pathname === '/api/legacy') {
        return sendJson(res, 200, {
          records: db.listLegacyStaging()
        });
      }

      if (req.method === 'POST' && pathname === '/api/validate') {
        const body = await readJsonBody(req);
        const record = body.record !== undefined ? body.record : body;
        const options = body.options || {};
        return sendJson(res, 200, pipeline.dryRunValidate(record, options));
      }

      if (req.method === 'POST' && pathname === '/api/ingest') {
        const body = await readJsonBody(req);
        const record = body.record !== undefined ? body.record : body;
        const options = body.options || {};
        const result = pipeline.validateAndIngest(record, options);
        const statusCode = result.shouldAppend ? 201 : (result.classification === 'INVALID' ? 400 : 200);
        return sendJson(res, statusCode, result);
      }

      if (req.method === 'POST' && pathname === '/api/ingest/batch') {
        const body = await readJsonBody(req);
        const records = Array.isArray(body) ? body : body.records;
        if (!Array.isArray(records)) {
          return sendJson(res, 400, { error: 'Expected an array of records or { records: [...] }' });
        }
        const result = pipeline.ingestBatch(records, body.options || {});
        return sendJson(res, 200, result);
      }

      if (req.method === 'POST' && pathname === '/api/legacy/stage') {
        const body = await readJsonBody(req);
        const records = Array.isArray(body.records) ? body.records : LEGACY_DIRTY_DATASET;
        const staged = db.stageLegacyRecords(records);
        return sendJson(res, 200, { stagedCount: staged, metrics: db.getMetrics() });
      }

      if (req.method === 'POST' && pathname === '/api/compact') {
        const body = await readJsonBody(req);
        const report = pipeline.compactAndCleanDatabase(body.options || {});
        return sendJson(res, 200, report);
      }

      if (req.method === 'POST' && pathname === '/api/demo/seed') {
        const stripped = SAMPLE_STREAM.map(({ expected, ...rest }) => rest);
        const batchResult = pipeline.ingestBatch(stripped);
        return sendJson(res, 200, {
          ...batchResult,
          metrics: db.getMetrics()
        });
      }

      if (req.method === 'POST' && pathname === '/api/reset') {
        db.resetAll();
        return sendJson(res, 200, { reset: true, metrics: db.getMetrics() });
      }

      // Serve static files from public/
      if (req.method === 'GET') {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const safePath = path.normalize(path.join(publicDir, relPath));
        if (!safePath.startsWith(path.normalize(publicDir))) {
          return sendJson(res, 403, { error: 'Forbidden' });
        }
        if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
          const ext = path.extname(safePath);
          const content = fs.readFileSync(safePath);
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Content-Length': content.length
          });
          res.end(content);
          return;
        }
      }

      return sendJson(res, 404, { error: `Route not found: ${req.method} ${pathname}` });
    } catch (err) {
      const code = err.message === 'Invalid JSON payload' ? 400 : 500;
      return sendJson(res, code, { error: err.message });
    }
  });

  return { server, db, pipeline };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3456);
  const { server, db } = createAppServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`Data Redundancy Removal System running at http://127.0.0.1:${port}`);
  });
  process.on('SIGINT', () => {
    db.close();
    server.close(() => process.exit(0));
  });
}

module.exports = { createAppServer };
