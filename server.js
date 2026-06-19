const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const chokidar = require('chokidar');
const matter = require('gray-matter');
const Database = require('better-sqlite3');

const CONFIG_PATH = process.argv[2] || path.join(__dirname, 'config.default.json');
const CACHE_DIR = path.join(__dirname, 'cache');

let config;
try { config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
catch(e) { console.error('Failed to load config:', e.message); process.exit(1); }

if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });

// ─── SQLite Vector Store ───────────────────────────────────────────
const DB_PATH = path.join(CACHE_DIR, 'vectors.db');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS chunks (
    id TEXT PRIMARY KEY,
    file_path TEXT NOT NULL,
    heading TEXT,
    content TEXT NOT NULL,
    tokens INTEGER,
    links TEXT,
    hash TEXT NOT NULL,
    updated_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS vectors (
    chunk_id TEXT PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
    vector BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_path);
`);

const insertChunkStmt = db.prepare(`INSERT OR REPLACE INTO chunks (id,file_path,heading,content,tokens,links,hash,updated_at) VALUES (?,?,?,?,?,?,?,?)`);
const insertVectorStmt = db.prepare(`INSERT OR REPLACE INTO vectors (chunk_id,vector) VALUES (?,?)`);
const allChunksStmt = db.prepare(`SELECT id,content,tokens,links FROM chunks`);
const chunkByFileStmt = db.prepare(`SELECT id,hash FROM chunks WHERE file_path = ?`);
const deleteChunkStmt = db.prepare(`DELETE FROM chunks WHERE id = ?`);
const getVectorStmt = db.prepare(`SELECT vector FROM vectors WHERE chunk_id = ?`);

function storeVector(id, vec) {
  const buf = Buffer.allocUnsafe(vec.length * 4);
  vec.forEach((v, i) => buf.writeFloatLE(v, i * 4));
  insertVectorStmt.run(id, buf);
}

function loadVector(id) {
  const row = getVectorStmt.get(id);
  if (!row) return null;
  const buf = row.vector;
  const vec = new Float32Array(buf.length / 4);
  for (let i = 0; i < vec.length; i++) vec[i] = buf.readFloatLE(i * 4);
  return vec;
}

function cosineSimilarity(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-10);
}

// ─── Markdown Chunker ─────────────────────────────────────────────
function splitByHeadings(text) {
  const sections = [];
  const lines = text.split('\n');
  let currentHeading = '';
  let currentContent = [];
  for (const line of lines) {
    if (/^#{1,4}\s/.test(line)) {
      if (currentContent.length > 0) {
        sections.push({ heading: currentHeading, content: currentContent.join('\n').trim() });
        currentContent = [];
      }
      currentHeading = line.replace(/^#+\s*/, '').trim();
    } else {
      currentContent.push(line);
    }
  }
  if (currentContent.length > 0) {
    sections.push({ heading: currentHeading, content: currentContent.join('\n').trim() });
  }
  return sections;
}

function estimateTokens(text) {
  return Math.ceil(text.replace(/\s+/g, ' ').length / 1.8);
}

function extractLinks(text) {
  const links = [];
  const re = /\[\[([^\]]+)\]\]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const parts = m[1].split('|');
    links.push(parts[0].split('/').pop().replace('.md', ''));
  }
  return [...new Set(links)];
}

function chunkMarkdown(filePath, content) {
  const parsed = matter(content);
  const body = parsed.content;
  const yamlLinks = parsed.data?.tags || [];
  const maxTokens = config.chunking.maxTokens;
  const minTokens = config.chunking.minTokens;
  const overlap = config.chunking.overlapTokens;

  let sections = [];
  if (config.chunking.splitByHeading) {
    sections = splitByHeadings(body);
  } else {
    sections = [{ heading: '', content: body }];
  }

  const chunks = [];
  for (const sec of sections) {
    if (!sec.content.trim()) continue;
    const tokens = estimateTokens(sec.content);
    if (tokens <= maxTokens) {
      chunks.push({
        file: filePath,
        heading: sec.heading,
        content: sec.content,
        tokens,
        links: extractLinks(sec.content)
      });
    } else {
      const paragraphs = sec.content.split(/\n\n+/);
      let buf = '';
      let bufTokens = 0;
      for (const p of paragraphs) {
        const pt = estimateTokens(p);
        if (bufTokens + pt > maxTokens && bufTokens >= minTokens) {
          chunks.push({
            file: filePath,
            heading: sec.heading,
            content: buf.trim(),
            tokens: bufTokens,
            links: extractLinks(buf)
          });
          buf = p;
          bufTokens = pt;
        } else {
          buf += (buf ? '\n\n' : '') + p;
          bufTokens += pt;
        }
      }
      if (buf.trim()) {
        chunks.push({
          file: filePath,
          heading: sec.heading,
          content: buf.trim(),
          tokens: Math.max(bufTokens, 1),
          links: extractLinks(buf)
        });
      }
    }
  }
  return chunks;
}

// ─── Embedding Client ──────────────────────────────────────────────
const EMBED_URL = `${config.embedding.baseURL}/embeddings`;
const EMBED_MODEL = config.embedding.model;
const EMBED_API_KEY = config.embedding.apiKey;

async function getEmbeddings(texts) {
  if (!texts.length) return [];
  const resp = await fetch(EMBED_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${EMBED_API_KEY}` },
    body: JSON.stringify({ model: EMBED_MODEL, input: texts })
  });
  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`Embedding API error ${resp.status}: ${err}`);
  }
  const data = await resp.json();
  return data.data.sort((a, b) => a.index - b.index).map(d => new Float32Array(d.embedding));
}

// ─── Vault Scanner ─────────────────────────────────────────────────
let isIndexing = false;
let indexProgress = { total: 0, done: 0, status: 'idle' };
const fileHashMap = new Map();

function getFileHash(content) {
  return crypto.createHash('md5').update(content).digest('hex');
}

async function processFile(filePath) {
  const absPath = path.join(config.vaultPath, filePath);
  if (!fs.existsSync(absPath)) return;
  const content = fs.readFileSync(absPath, 'utf8');
  const hash = getFileHash(content);

  const existing = chunkByFileStmt.all(filePath);
  const existingHashes = new Set(existing.map(r => r.hash));
  if (existing.length > 0 && existingHashes.has(hash)) return; // unchanged

  const txn = db.transaction(() => {
    for (const row of existing) deleteChunkStmt.run(row.id);
    const chunks = chunkMarkdown(filePath, content);
    for (const c of chunks) {
      const id = crypto.randomUUID();
      insertChunkStmt.run(id, filePath, c.heading, c.content, c.tokens, JSON.stringify(c.links), hash, Date.now());
    }
  });
  txn();
  fileHashMap.set(filePath, hash);
  return true;
}

async function buildIndex(force = false) {
  if (isIndexing) return { status: 'already_running' };
  isIndexing = true;

  if (force) {
    db.exec('DELETE FROM vectors; DELETE FROM chunks;');
    fileHashMap.clear();
  }

  const glob = config.vaultGlob;
  const ignore = config.ignorePatterns || [];
  const allFiles = [];
  function walk(dir, base = '') {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      const rel = path.join(base, e.name);
      if (ignore.some(p => rel.startsWith(p) || rel === p)) continue;
      if (e.isDirectory()) walk(path.join(dir, e.name), rel);
      else if (e.name.endsWith('.md')) allFiles.push(rel);
    }
  }
  walk(config.vaultPath);

  indexProgress = { total: allFiles.length, done: 0, status: 'chunking' };

  const changedFiles = [];
  for (const file of allFiles) {
    const changed = await processFile(file);
    if (changed) changedFiles.push(file);
    indexProgress.done++;
  }

  const allChunks = allChunksStmt.all();
  const chunksToEmbed = allChunks.filter(c => {
    const v = loadVector(c.id);
    return !v || force || changedFiles.some(f => c.id.includes(f));
  });

  indexProgress.total = chunksToEmbed.length;
  indexProgress.done = 0;
  indexProgress.status = 'embedding';

  const batchSize = config.embedding.batchSize;
  for (let i = 0; i < chunksToEmbed.length; i += batchSize) {
    const batch = chunksToEmbed.slice(i, i + batchSize);
    const texts = batch.map(c => c.content);
    try {
      const vecs = await getEmbeddings(texts);
      const txn = db.transaction(() => {
        for (let j = 0; j < batch.length; j++) storeVector(batch[j].id, vecs[j]);
      });
      txn();
    } catch (e) {
      console.error(`Embed batch ${i}: ${e.message}`);
    }
    indexProgress.done += batch.length;
  }

  indexProgress.status = 'ready';
  isIndexing = false;
  return { status: 'done', chunks: allChunks.length, embedded: chunksToEmbed.length };
}

// ─── Retriever ─────────────────────────────────────────────────────
function calculateLinkBoost(chunkLinks, queryTokens) {
  if (!config.retrieval.boostDoubleLinks) return 1.0;
  if (!chunkLinks || chunkLinks.length === 0) return 1.0;
  const boost = config.retrieval.linkBoostFactor;
  let score = 1.0;
  for (const link of chunkLinks) {
    for (const qt of queryTokens) {
      if (link.toLowerCase().includes(qt.toLowerCase()) || qt.toLowerCase().includes(link.toLowerCase())) {
        score *= boost;
        break;
      }
    }
  }
  return Math.min(score, 2.5);
}

async function retrieve(query) {
  const queryTokens = query.split(/[\s,，。！？、]+/).filter(t => t.length > 0);
  let queryVecs;
  try {
    queryVecs = await getEmbeddings([query]);
  } catch (e) {
    return { results: [], error: `Embedding failed: ${e.message}` };
  }
  const queryVec = queryVecs[0];

  const allChunks = allChunksStmt.all();
  const scored = [];
  for (const chunk of allChunks) {
    const vec = loadVector(chunk.id);
    if (!vec) continue;
    let sim = cosineSimilarity(queryVec, vec);
    const links = JSON.parse(chunk.links || '[]');
    sim *= calculateLinkBoost(links, queryTokens);
    if (sim >= config.retrieval.similarityThreshold) {
      scored.push({ id: chunk.id, content: chunk.content, tokens: chunk.tokens, similarity: sim });
    }
  }

  scored.sort((a, b) => b.similarity - a.similarity);
  const topK = scored.slice(0, config.retrieval.topK);

  const seen = new Set();
  const deduped = [];
  for (const r of topK) {
    const sig = r.content.slice(0, 80);
    if (!seen.has(sig)) { seen.add(sig); deduped.push(r); }
  }

  let totalTokens = 0;
  const selected = [];
  for (const r of deduped) {
    if (totalTokens + r.tokens > config.retrieval.maxInjectedTokens) {
      const remaining = config.retrieval.maxInjectedTokens - totalTokens;
      if (remaining > 80) {
        selected.push({ ...r, content: r.content.slice(0, Math.floor(remaining * 1.8)).trim() + '…', tokens: remaining });
      }
      break;
    }
    totalTokens += r.tokens;
    selected.push(r);
  }

  return { results: selected, totalTokens };
}

// ─── Express API ───────────────────────────────────────────────────
const app = express();
app.use(cors());
app.use(express.json());

app.get('/api/status', (req, res) => {
  const all = allChunksStmt.all();
  const embedded = all.filter(c => loadVector(c.id) !== null).length;
  res.json({
    status: isIndexing ? 'indexing' : 'ready',
    progress: indexProgress,
    vault: config.vaultPath,
    model: EMBED_MODEL,
    chunks: all.length,
    embedded,
    uptime: process.uptime()
  });
});

app.get('/api/config', (req, res) => {
  res.json({
    vaultPath: config.vaultPath,
    embedding: { model: EMBED_MODEL, baseURL: config.embedding.baseURL },
    retrieval: config.retrieval,
    chunking: config.chunking
  });
});

app.post('/api/config', (req, res) => {
  const { vaultPath, embeddingModel, embeddingBaseURL, topK, maxTokens } = req.body;
  if (vaultPath) config.vaultPath = vaultPath;
  if (embeddingModel) config.embedding.model = embeddingModel;
  if (embeddingBaseURL) config.embedding.baseURL = embeddingBaseURL;
  if (topK) config.retrieval.topK = parseInt(topK);
  if (maxTokens) config.retrieval.maxInjectedTokens = parseInt(maxTokens);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  res.json({ ok: true });
});

app.post('/api/index', async (req, res) => {
  const force = req.body?.force || false;
  res.json({ status: 'started' });
  buildIndex(force).then(r => console.log('Index done:', r)).catch(e => console.error('Index error:', e));
});

app.post('/api/retrieve', async (req, res) => {
  const { query } = req.body;
  if (!query) return res.status(400).json({ error: 'missing query' });
  const result = await retrieve(query);
  res.json(result);
});

// ─── File Watcher ──────────────────────────────────────────────────
let watcher;
function startWatcher() {
  if (watcher) watcher.close();
  watcher = chokidar.watch(path.join(config.vaultPath, '**/*.md'), {
    ignored: config.ignorePatterns.map(p => path.join(config.vaultPath, p)),
    persistent: true,
    ignoreInitial: true
  });
  watcher.on('add', async (p) => {
    const rel = path.relative(config.vaultPath, p);
    console.log(`[watch] + ${rel}`);
    await processFile(rel);
    const chunks = chunkByFileStmt.all(rel);
    const texts = chunks.map(c => {
      const row = db.prepare('SELECT content FROM chunks WHERE id = ?').get(c.id);
      return row.content;
    });
    if (texts.length) {
      try {
        const vecs = await getEmbeddings(texts);
        const txn = db.transaction(() => {
          texts.forEach((_, i) => storeVector(chunks[i].id, vecs[i]));
        });
        txn();
      } catch(e) { console.error('Embed new file error:', e.message); }
    }
  });
  watcher.on('change', async (p) => {
    const rel = path.relative(config.vaultPath, p);
    console.log(`[watch] ~ ${rel}`);
    await processFile(rel);
  });
  watcher.on('unlink', (p) => {
    const rel = path.relative(config.vaultPath, p);
    console.log(`[watch] - ${rel}`);
    const chunks = chunkByFileStmt.all(rel);
    const txn = db.transaction(() => {
      for (const c of chunks) deleteChunkStmt.run(c.id);
    });
    txn();
  });
}

// ─── Startup ───────────────────────────────────────────────────────
const PORT = config.server.port;
const HOST = config.server.host;

app.listen(PORT, HOST, async () => {
  console.log(`\n  ST-Obsidian-RAG Bridge v1.0`);
  console.log(`  Server: http://${HOST}:${PORT}`);
  console.log(`  Vault:  ${config.vaultPath}`);
  console.log(`  Model:  ${EMBED_MODEL}\n`);

  startWatcher();
  console.log('[init] Building index...');
  buildIndex().then(r => console.log('[init]', r)).catch(e => console.error('[init]', e));
});
