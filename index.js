(function() {
'use strict';

const EXT = 'obsidian-rag';
const DB_NAME = 'rag-index-db';
const DB_VERSION = 1;

// ─── Defaults ──────────────────────────────────────────────────────
const DEFAULTS = {
  apiUrl: 'http://localhost:11434/v1',
  apiKey: 'ollama',
  model: 'bge-m3',
  topK: 5,
  threshold: 0.40,
  maxTokens: 1500,
  enabled: true,
  debug: false,
};

let S = { ...DEFAULTS };
let status = { state: 'idle', chunks: 0, vectors: 0, dim: 0, msg: '' };

// ─── Persistence ───────────────────────────────────────────────────
function load() { try { const s = localStorage.getItem(`${EXT}_cfg`); if (s) Object.assign(S, JSON.parse(s)); } catch(e) {} }
function save() { localStorage.setItem(`${EXT}_cfg`, JSON.stringify(S)); }
function ui(id) { return document.getElementById(`${EXT}-${id}`); }

// ─── IndexedDB ─────────────────────────────────────────────────────
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('chunks')) {
        const store = db.createObjectStore('chunks', { keyPath: 'id' });
        store.createIndex('id', 'id', { unique: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function storeChunks(chunks) {
  const db = await openDB();
  const tx = db.transaction('chunks', 'readwrite');
  const store = tx.objectStore('chunks');
  for (const c of chunks) store.put(c);
  return new Promise(r => { tx.oncomplete = r; });
}

async function getAllChunks() {
  const db = await openDB();
  const tx = db.transaction('chunks', 'readonly');
  return new Promise((resolve, reject) => {
    const req = tx.objectStore('chunks').getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function clearDB() {
  const db = await openDB();
  const tx = db.transaction('chunks', 'readwrite');
  tx.objectStore('chunks').clear();
  return new Promise(r => { tx.oncomplete = r; });
}

async function countChunks() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction('chunks', 'readonly').objectStore('chunks').count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ─── Chunker ───────────────────────────────────────────────────────
function splitHeadings(text) {
  const secs = []; let h = '', buf = [];
  for (const line of text.split('\n')) {
    if (/^#{1,4}\s/.test(line)) {
      if (buf.length) secs.push({ h, t: buf.join('\n').trim() });
      h = line.replace(/^#+\s*/, '').trim(); buf = [];
    } else { buf.push(line); }
  }
  if (buf.length) secs.push({ h, t: buf.join('\n').trim() });
  return secs;
}

function estTokens(t) { return Math.ceil(t.replace(/\s+/g,' ').length / 1.8); }

function extLinks(t) {
  const re = /\[\[([^\]]+)\]\]/g; let m; const s = new Set();
  while ((m = re.exec(t)) !== null) { const p = m[1].split('|')[0].split('/').pop().replace('.md',''); s.add(p); }
  return [...s];
}

function chunkText(text) {
  const secs = splitHeadings(text);
  const out = [];
  for (const s of secs) {
    if (!s.t.trim()) continue;
    const tok = estTokens(s.t);
    if (tok <= 800) {
      out.push({ heading: s.h, content: s.t, tokens: tok, links: extLinks(s.t) });
    } else {
      const pars = s.t.split(/\n\n+/); let b = '', bt = 0;
      for (const p of pars) {
        const pt = estTokens(p);
        if (bt + pt > 800 && bt >= 100) {
          out.push({ heading: s.h, content: b.trim(), tokens: bt, links: extLinks(b) });
          b = p; bt = pt;
        } else { b += (b?'\n\n':'') + p; bt += pt; }
      }
      if (b.trim()) out.push({ heading: s.h, content: b.trim(), tokens: Math.max(bt,1), links: extLinks(b) });
    }
  }
  return out;
}

// ─── Embedding ─────────────────────────────────────────────────────
async function getEmbedding(text) {
  const resp = await fetch(`${S.apiUrl}/embeddings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${S.apiKey}` },
    body: JSON.stringify({ model: S.model, input: text })
  });
  if (!resp.ok) throw new Error(`API ${resp.status}: ${await resp.text().catch(()=>'')}`);
  const d = await resp.json();
  return d.data?.[0]?.embedding || d.data?.sort((a,b)=>a.index-b.index).map(x=>x.embedding);
}

async function getEmbeddingsBatched(texts, onProgress) {
  const vecs = [];
  const B = 16;
  for (let i = 0; i < texts.length; i += B) {
    const batch = texts.slice(i, i + B);
    const resp = await fetch(`${S.apiUrl}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${S.apiKey}` },
      body: JSON.stringify({ model: S.model, input: batch })
    });
    if (!resp.ok) throw new Error(`API ${resp.status}`);
    const d = await resp.json();
    const sorted = (d.data || []).sort((a,b) => a.index - b.index);
    for (const v of sorted) vecs.push(v.embedding);
    if (onProgress) onProgress(i + batch.length, texts.length);
  }
  return vecs;
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-10);
}

// ─── Index ─────────────────────────────────────────────────────────
async function buildIndex(text, progCb) {
  const chunks = chunkText(text);
  if (!chunks.length) throw new Error('无可分块内容');

  progCb({ phase: 'chunked', n: chunks.length });

  const texts = chunks.map(c => c.content);
  let vecs;
  let done = 0;
  vecs = await getEmbeddingsBatched(texts, (n, total) => {
    done = n;
    progCb({ phase: 'embedding', n: done, total });
  });

  const data = chunks.map((c, i) => ({
    id: `c${i}`,
    heading: c.heading,
    content: c.content,
    tokens: c.tokens,
    links: JSON.stringify(c.links),
    vector: vecs[i],
    ts: Date.now()
  }));

  await clearDB();
  await storeChunks(data);

  status.chunks = data.length;
  status.vectors = data.length;
  status.dim = vecs[0]?.length || 0;
  status.state = 'ready';

  return data.length;
}

// ─── Search ────────────────────────────────────────────────────────
async function search(query) {
  const all = await getAllChunks();
  if (!all.length) return [];

  let qvec;
  try {
    const emb = await getEmbedding(query);
    qvec = Array.isArray(emb[0]) ? emb[0] : emb;
  } catch(e) { return []; }

  const scored = [];
  for (const c of all) {
    if (!c.vector) continue;
    let sim = cosine(qvec, c.vector);
    const links = JSON.parse(c.links || '[]');
    const qwords = query.split(/[\s,，。！？、]+/).filter(w => w.length > 0);
    for (const l of links) {
      for (const w of qwords) {
        if (l.toLowerCase().includes(w.toLowerCase()) || w.toLowerCase().includes(l.toLowerCase())) {
          sim *= 1.2; break;
        }
      }
    }
    sim = Math.min(sim, 2.0);
    if (sim >= S.threshold) scored.push({ ...c, similarity: sim });
  }

  scored.sort((a, b) => b.similarity - a.similarity);
  const dedup = [];
  const seen = new Set();
  for (const r of scored) {
    const sig = r.content.slice(0, 60);
    if (!seen.has(sig)) { seen.add(sig); dedup.push(r); }
    if (dedup.length >= S.topK * 2) break;
  }

  let tk = 0;
  const out = [];
  for (const r of dedup.slice(0, S.topK * 2)) {
    if (tk + r.tokens > S.maxTokens) break;
    tk += r.tokens;
    out.push(r);
  }
  return out.slice(0, S.topK);
}

// ─── Knowledge Formatting ──────────────────────────────────────────
function fmt(results) {
  if (!results.length) return '';
  let o = '[世界知识]\n';
  for (const r of results) {
    const h = r.heading ? `## ${r.heading}\n` : '';
    o += h + r.content + '\n';
  }
  return o;
}

// ─── ST Context Injection ──────────────────────────────────────────
let hooked = false;
let lastKnow = '';

function hookST() {
  if (hooked) return;
  try {
    const es = window.eventSource;
    if (es) {
      es.on('generate', async () => {
        if (!S.enabled || !lastKnow) return;
        try {
          const ctx = window.getContext?.();
          if (ctx?.systemPrompts) ctx.systemPrompts.push(lastKnow);
          else if (ctx?.system_prompt) ctx.system_prompt = lastKnow + '\n\n' + ctx.system_prompt;
        } catch(e) {}
        if (!S.debug) lastKnow = '';
      });
      hooked = true;
    }
  } catch(e) {}

  // Fallback: patch sendStringAsMessage
  if (!hooked && typeof window.sendStringAsMessage === 'function') {
    const orig = window.sendStringAsMessage;
    window.sendStringAsMessage = async function() {
      const msg = arguments[0];
      if (typeof msg === 'string' && msg.length > 2 && S.enabled) {
        try {
          const r = await search(msg);
          lastKnow = fmt(r);
        } catch(e) {}
      }
      return orig.apply(this, arguments);
    };
    hooked = true;
  }

  // Slash command
  if (typeof window.registerSlashCommand === 'function') {
    window.registerSlashCommand('rag', async (args) => {
      if (!args.trim()) return '用法: /rag <查询> 或 /rag status';
      if (args.trim() === 'status') return `索引: ${status.chunks} chunks | 向量: ${status.vectors} | ${status.state}`;
      const r = await search(args.trim());
      if (!r.length) return '未找到相关知识。请确认已索引内容。';
      lastKnow = fmt(r);
      return `已注入 ${r.length} 条知识 (${r.reduce((a,c)=>a+c.tokens,0)} tokens)`;
    });
  }
}

// ─── UI ────────────────────────────────────────────────────────────
function html() {
  return `
<style>
#${EXT}-panel { font-size:12px; padding:8px; color:#ccc; font-family:monospace; }
#${EXT}-panel h3 { margin:0 0 6px; color:#fff; }
#${EXT}-panel label { display:block; margin:6px 0 2px; color:#aaa; font-size:11px; }
#${EXT}-panel input, #${EXT}-panel select, #${EXT}-panel textarea {
  width:100%; box-sizing:border-box; background:#1a1a2e; color:#ddd; border:1px solid #444;
  padding:4px 6px; font-size:12px; border-radius:3px; font-family:monospace;
}
#${EXT}-panel textarea { resize:vertical; min-height:120px; }
#${EXT}-panel button {
  background:#2a2a4a; color:#ddd; border:1px solid #555; padding:5px 10px;
  cursor:pointer; border-radius:3px; font-size:12px; margin:2px;
}
#${EXT}-panel button:hover { background:#3a3a6a; }
#${EXT}-panel button.primary { background:#1a6a3a; border-color:#2a8a4a; }
#${EXT}-panel button.danger { background:#6a1a1a; border-color:#8a2a2a; }
#${EXT}-panel .bar { height:4px; background:#333; border-radius:2px; margin:4px 0; overflow:hidden; }
#${EXT}-panel .bar-fill { height:100%; background:#3a8a5a; transition:width .3s; }
#${EXT}-panel .status { padding:4px 8px; border-radius:3px; font-size:11px; display:inline-block; }
#${EXT}-panel .s-ok { background:#1a3a1a; color:#5a5; }
#${EXT}-panel .s-warn { background:#3a3a1a; color:#aa5; }
#${EXT}-panel .s-err { background:#3a1a1a; color:#a55; }
#${EXT}-panel .row { display:flex; gap:4px; }
#${EXT}-panel .row>* { flex:1; }
</style>
<div id="${EXT}-panel">
<h3>Obsidian RAG Bridge</h3>

<div id="${EXT}-status-line" style="margin-bottom:6px;"></div>

<label>Embedding API URL</label>
<div class="row">
  <input id="${EXT}-api-url" placeholder="http://localhost:11434/v1">
  <button id="${EXT}-btn-test" style="flex:0 0 60px;">测试</button>
</div>

<label>API Key</label>
<input id="${EXT}-api-key" type="password" placeholder="ollama / sk-xxx">

<label>Model</label>
<select id="${EXT}-api-model">
  <option value="bge-m3">bge-m3 (Ollama)</option>
  <option value="nomic-embed-text">nomic-embed-text (Ollama)</option>
  <option value="text-embedding-3-small">text-embedding-3-small (OpenAI)</option>
  <option value="bge-small-zh-v1.5">bge-small-zh-v1.5</option>
  <option value="jina-embeddings-v2-base-zh">jina-embeddings-v2 (中文)</option>
</select>

<hr style="border-color:#333;margin:8px 0;">

<label>世界书内容 (粘贴 Markdown)</label>
<textarea id="${EXT}-ta" placeholder="在此粘贴世界书 Markdown 内容...
或点击下方按钮从文件加载..."></textarea>

<div class="row" style="margin:4px 0;">
  <button id="${EXT}-btn-file" class="primary">从文件加载</button>
  <button id="${EXT}-btn-index" class="primary">索引全部内容</button>
  <button id="${EXT}-btn-clear" class="danger">清空索引</button>
</div>

<div id="${EXT}-prog" style="display:none;">
  <div class="bar"><div id="${EXT}-bar" class="bar-fill" style="width:0%"></div></div>
  <div id="${EXT}-prog-txt" style="font-size:11px;color:#aaa;"></div>
</div>

<hr style="border-color:#333;margin:8px 0;">

<label>检索设置</label>
<div class="row">
  <div>Top-K <input id="${EXT}-topk" type="number" min="1" max="20" style="width:50px;"></div>
  <div>阈值 <input id="${EXT}-thres" type="number" min="0.1" max="0.9" step="0.05" style="width:55px;"></div>
  <div>Token上限 <input id="${EXT}-maxtok" type="number" min="200" max="4000" style="width:60px;"></div>
</div>

<label style="margin-top:6px;">
  <input id="${EXT}-enabled" type="checkbox"> 启用自动检索
  <input id="${EXT}-debug" type="checkbox" style="margin-left:12px;"> 调试模式
</label>

<hr style="border-color:#333;margin:8px 0;">

<div class="row">
  <input id="${EXT}-query" placeholder="测试检索...">
  <button id="${EXT}-btn-search" style="flex:0 0 50px;">检索</button>
</div>
<div id="${EXT}-result" style="max-height:200px;overflow-y:auto;font-size:11px;margin-top:4px;white-space:pre-wrap;border-top:1px solid #333;padding-top:4px;"></div>

</div>`;
}

function refreshStatus() {
  const el = ui('status-line');
  if (!el) return;
  const c = status.chunks;
  const v = status.vectors;
  if (status.state === 'indexing') {
    el.innerHTML = `<span class="status s-warn">索引中...</span>`;
  } else if (c > 0) {
    el.innerHTML = `<span class="status s-ok">就绪</span> ${c} chunks | ${v} 向量 | ${status.dim}维`;
  } else {
    el.innerHTML = `<span class="status s-err">空</span> 请粘贴内容并点击「索引全部内容」`;
  }
}

function setProg(pct, txt) {
  const bar = ui('bar');
  const pt = ui('prog-txt');
  const pc = ui('prog');
  if (bar) bar.style.width = pct + '%';
  if (pt) pt.textContent = txt;
  if (pc) pc.style.display = pct > 0 && pct < 100 ? 'block' : 'none';
}

let uiInjected = false;
let injectAttempts = 0;
const MAX_ATTEMPTS = 60;

async function initUI() {
  // selectors covering ST v1.10 ~ v1.12+
  const SELECTORS = [
    '#extensions_settings',
    '#extensions_settings_panel',
    '#extensions_panel',
    '#extensions_settings_container',
    '.extensions_block',
    '.extensions-settings',
    '[data-extension-settings]',
    '#rm_extensions_block',
  ];

  function tryInject() {
    injectAttempts++;
    for (const sel of SELECTORS) {
      const el = document.querySelector(sel);
      if (el && !el.querySelector(`#${EXT}-panel`)) {
        const div = document.createElement('div');
        div.id = `${EXT}-container`;
        div.innerHTML = html();
        el.appendChild(div);
        console.log(`[${EXT}] UI injected into "${sel}" (attempt ${injectAttempts})`);
        uiInjected = true;
        bindUI();
        loadConfig();
        return true;
      }
    }
    return false;
  }

  if (tryInject()) return;

  // Watch for dynamic DOM insertion of extension panel
  const observer = new MutationObserver(() => {
    if (uiInjected) { observer.disconnect(); return; }
    if (tryInject()) observer.disconnect();
  });
  observer.observe(document.body, { childList: true, subtree: true });

  // Periodic retry
  const ival = setInterval(() => {
    if (uiInjected || injectAttempts >= MAX_ATTEMPTS) { clearInterval(ival); return; }
    if (tryInject()) clearInterval(ival);
    // Last resort: inject as floating panel
    if (injectAttempts >= MAX_ATTEMPTS - 3 && !uiInjected) {
      console.log(`[${EXT}] Falling back to floating panel`);
      const div = document.createElement('div');
      div.id = `${EXT}-container`;
      div.style.cssText = 'position:fixed;top:60px;right:10px;z-index:99999;width:420px;max-height:90vh;overflow-y:auto;background:#111;border:2px solid #555;border-radius:6px;padding:10px;';
      div.innerHTML = html();
      document.body.appendChild(div);
      uiInjected = true;
      bindUI();
      loadConfig();
      clearInterval(ival);
    }
  }, 800);
}

function loadConfig() {
  load();
  ui('api-url').value = S.apiUrl;
  ui('api-key').value = S.apiKey;
  ui('api-model').value = S.model;
  ui('topk').value = S.topK;
  ui('thres').value = S.threshold;
  ui('maxtok').value = S.maxTokens;
  ui('enabled').checked = S.enabled;
  ui('debug').checked = S.debug;
  countChunks().then(n => {
    status.chunks = n; status.vectors = n;
    if (n > 0) status.state = 'ready';
    refreshStatus();
  });
}

function syncConfig() {
  S.apiUrl = ui('api-url').value.trim() || DEFAULTS.apiUrl;
  S.apiKey = ui('api-key').value.trim() || DEFAULTS.apiKey;
  S.model = ui('api-model').value;
  S.topK = parseInt(ui('topk').value) || 5;
  S.threshold = parseFloat(ui('thres').value) || 0.40;
  S.maxTokens = parseInt(ui('maxtok').value) || 1500;
  S.enabled = ui('enabled').checked;
  S.debug = ui('debug').checked;
  save();
  refreshStatus();
}

function bindUI() {
  ui('btn-test')?.addEventListener('click', async () => {
    syncConfig();
    try {
      const v = await getEmbedding('测试');
      const dim = Array.isArray(v) ? v.length : (Array.isArray(v[0]) ? v[0].length : 0);
      ui('result').textContent = `✓ 连接成功! 向量维度: ${dim}`;
    } catch(e) {
      ui('result').textContent = `✗ 连接失败: ${e.message}`;
    }
  });

  ui('btn-index')?.addEventListener('click', async () => {
    syncConfig();
    const text = ui('ta').value.trim();
    if (!text) { ui('result').textContent = '请先粘贴世界书内容'; return; }
    setProg(0, '开始分块...');
    status.state = 'indexing'; refreshStatus();
    try {
      const n = await buildIndex(text, (p) => {
        if (p.phase === 'chunked') setProg(10, `已分块: ${p.n} chunks`);
        else if (p.phase === 'embedding') setProg(10 + Math.floor(p.n / p.total * 85), `向量化: ${p.n}/${p.total}`);
      });
      setProg(100, `完成! ${n} chunks`);
      setTimeout(() => setProg(0, ''), 2000);
      await countChunks().then(n => { status.chunks = n; status.vectors = n; });
      status.state = 'ready'; refreshStatus();
      ui('result').textContent = `✓ 索引完成: ${n} chunks`;
    } catch(e) {
      status.state = 'error'; refreshStatus();
      setProg(0, '');
      ui('result').textContent = `✗ 索引失败: ${e.message}`;
    }
  });

  ui('btn-clear')?.addEventListener('click', async () => {
    if (!confirm('清空所有索引数据?')) return;
    await clearDB();
    status.chunks = 0; status.vectors = 0; status.state = 'idle';
    refreshStatus();
    ui('result').textContent = '索引已清空';
  });

  ui('btn-file')?.addEventListener('click', async () => {
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.md,.txt'; inp.multiple = true;
    inp.onchange = async () => {
      let all = '';
      for (const f of inp.files) {
        all += await f.text() + '\n\n';
      }
      ui('ta').value = all;
      ui('result').textContent = `已加载 ${inp.files.length} 个文件`;
    };
    inp.click();
  });

  ui('btn-search')?.addEventListener('click', async () => {
    syncConfig();
    const q = ui('query').value.trim();
    if (!q) return;
    try {
      const r = await search(q);
      if (!r.length) { ui('result').textContent = '未找到相关知识'; return; }
      lastKnow = fmt(r);
      ui('result').textContent = r.map((x,i) =>
        `${i+1}. [${(x.similarity*100).toFixed(0)}%] ${x.heading||'(无标题)'}\n${x.content.slice(0,200)}...`
      ).join('\n\n');
      if (S.enabled) ui('result').textContent += '\n\n(已注入到下次对话)';
    } catch(e) {
      ui('result').textContent = `检索失败: ${e.message}`;
    }
  });

  // Auto-save on change
  for (const id of ['api-url','api-key','api-model','topk','thres','maxtok']) {
    ui(id)?.addEventListener('change', syncConfig);
  }
  ui('enabled')?.addEventListener('change', syncConfig);
  ui('debug')?.addEventListener('change', syncConfig);

  // Debounced re-index on text change (optional)
  ui('api-model')?.addEventListener('change', () => {
    const custom = ui('api-model').value;
    if (![...ui('api-model').options].some(o => o.value === custom)) {
      const opt = document.createElement('option');
      opt.value = custom; opt.textContent = custom;
      ui('api-model').appendChild(opt);
    }
  });
}

// ─── Startup ───────────────────────────────────────────────────────
load();
initUI();
hookST();

// Init status
countChunks().then(n => {
  status.chunks = n; status.vectors = n;
  if (n > 0) status.state = 'ready';
  refreshStatus();
});

console.log(`[${EXT}] v2.0 纯浏览器端RAG已加载 | 索引:${status.chunks} chunks`);
})();
