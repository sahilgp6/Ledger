// On-device language model ("Ask Ledger"), powered by WebLLM over WebGPU.
// Model weights download once from Hugging Face (official mlc-ai builds) and are stored on the phone.
// The compiled model code (.wasm) is served from this site. No financial data is ever sent anywhere:
// prompts are built and answered entirely on the device.

export const MODELS = [
  { id: 'Qwen2.5-1.5B-Instruct-q4f16_1-MLC', label: 'Qwen 2.5 · 1.5B', size: 'about 1 GB', lib: 'Qwen2-1.5B-Instruct-q4f16_1_cs1k-webgpu.wasm', vram: 1629.75, note: 'Best quality. Recommended.' },
  { id: 'Llama-3.2-1B-Instruct-q4f16_1-MLC', label: 'Llama 3.2 · 1B', size: 'about 700 MB', lib: 'Llama-3.2-1B-Instruct-q4f16_1_cs1k-webgpu.wasm', vram: 879.04, note: 'Smaller and lighter. Use if Qwen is unstable.' },
];
export const modelById = (id) => MODELS.find((m) => m.id === id);

let webllm = null, engine = null, engineModel = null, worker = null, loading = null;

const appConfig = () => ({
  model_list: MODELS.map((m) => ({
    model: `https://huggingface.co/mlc-ai/${m.id}`,
    model_id: m.id,
    model_lib: new URL(`../vendor/models/${m.lib}`, import.meta.url).href,
    vram_required_MB: m.vram,
    low_resource_required: true,
    overrides: { context_window_size: 4096 },
  })),
  cacheBackend: 'cache',
});

async function lib() { if (!webllm) webllm = await import('../vendor/web-llm.js'); return webllm; }

export async function gpuStatus() {
  if (!navigator.gpu) return { ok: false, why: 'This browser has no WebGPU. On iPhone it needs iOS 26 or later.' };
  try {
    const a = await navigator.gpu.requestAdapter();
    if (!a) return { ok: false, why: 'WebGPU is present but no GPU adapter is available.' };
    return { ok: true, maxBuffer: a.limits?.maxBufferSize };
  } catch (e) { return { ok: false, why: 'WebGPU could not start: ' + e.message }; }
}

// Checks the phone's download cache directly, so asking "is it downloaded?" doesn't load the 6.8 MB model library.
// Same test WebLLM uses: the model's file list and every file on it are in the cache.
export async function isDownloaded(id) {
  try {
    if (!('caches' in self)) return false;
    const base = `https://huggingface.co/mlc-ai/${id}/resolve/main/`;
    const c = await caches.open('webllm/model');
    const r = await c.match(base + 'tensor-cache.json'); if (!r) return false;
    const list = await r.json();
    const have = new Set((await c.keys()).map((q) => q.url));
    return (list.records || []).every((x) => have.has(new URL(x.dataPath, base).href));
  } catch { return false; }
}

export const isLoaded = (id) => !!engine && engineModel === id;
export const busy = () => !!loading;

// Downloads (first time) and loads the model into memory. onProgress({ progress 0..1, text })
export async function load(id, onProgress) {
  if (engine && engineModel === id) return engine;
  if (loading) return loading;
  loading = (async () => {
    await unload();
    const { CreateWebWorkerMLCEngine } = await lib();
    worker = new Worker(new URL('./llm-worker.js', import.meta.url), { type: 'module' });
    engine = await CreateWebWorkerMLCEngine(worker, id, { appConfig: appConfig(), initProgressCallback: (r) => onProgress?.({ progress: r.progress ?? 0, text: r.text || '' }) });
    engineModel = id;
    return engine;
  })();
  try { return await loading; }
  catch (e) { await unload(); throw e; }
  finally { loading = null; }
}

export async function unload() {
  try { await engine?.unload(); } catch { /* ignore */ }
  try { worker?.terminate(); } catch { /* ignore */ }
  engine = null; engineModel = null; worker = null;
}

export async function remove(id) {
  if (engineModel === id) await unload();
  const l = await lib();
  await l.deleteModelAllInfoInCache(id, appConfig());
}

// One request at a time: two overlapping requests can trip over each other's JSON grammar
let chain = Promise.resolve();
const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
const broken = (e) => /deleted object|GrammarMatcher|BindingError|already (been )?(deleted|disposed)|disposed/i.test(String(e?.message || e));
// If the model's state gets stuck (seen on iPhone as "deleted object" or "already been disposed"), restart it and try once more
async function complete(req) {
  try { return await engine.chat.completions.create(req); }
  catch (e) {
    if (!broken(e)) throw e;
    const id = engineModel; await unload(); await load(id);
    return await engine.chat.completions.create(req);
  }
}
const firstJSON = (txt) => {
  const t = String(txt).replace(/```(?:json)?/gi, '');
  const i = t.indexOf('{'), j = t.lastIndexOf('}');
  return JSON.parse(i >= 0 && j > i ? t.slice(i, j + 1) : t);
};
// Make the reply match the schema: missing strings become "", values outside an enum become ""
function conform(obj, schema) {
  if (schema?.type !== 'object' || !obj || typeof obj !== 'object') return obj;
  for (const [k, sub] of Object.entries(schema.properties || {})) {
    let v = obj[k];
    if (sub.type === 'string') { v = v == null ? '' : String(v); if (sub.enum && !sub.enum.includes(v)) v = sub.enum.includes('') ? '' : sub.enum.includes('unknown') ? 'unknown' : sub.enum[sub.enum.length - 1]; }
    else if (sub.type === 'number' || sub.type === 'integer') v = Number(v) || 0;
    else if (sub.type === 'boolean') v = v === true || v === 'true';
    else if (sub.type === 'array') v = Array.isArray(v) ? v.map((x) => conform(x, sub.items)) : [];
    obj[k] = v;
  }
  return obj;
}
const shape = (schema) => JSON.stringify(Object.fromEntries(Object.entries(schema.properties || {}).map(([k, sub]) => [k, sub.enum ? (sub.enum.length > 12 ? 'one of the ids listed' : sub.enum.join(' | ')) : sub.type === 'array' ? [Object.fromEntries(Object.keys(sub.items?.properties || {}).map((x) => [x, '...']))] : sub.type])));

// One JSON answer. Plain generation plus strict instructions; WebLLM's grammar mode is avoided
// because it breaks on iPhone. The reply is then checked against the schema in code.
export function askJSON(system, user, schema, maxTokens = 400) {
  return serial(async () => {
    if (!engine) throw new Error('Model not loaded');
    const sys = `${system}\n\nReply with exactly one JSON object and nothing else, shaped like: ${shape(schema)}`;
    let last;
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await complete({ messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], temperature: 0, max_tokens: maxTokens });
      try { return conform(firstJSON(r.choices?.[0]?.message?.content || ''), schema); } catch (e) { last = e; }
    }
    throw new Error('The AI gave an answer Ledger could not read. Try asking a different way.' + (last ? '' : ''));
  });
}
// A short written answer (used for advice; the numbers come from the app, the model only explains them)
export function askText(system, user, maxTokens = 450) {
  return serial(async () => {
    if (!engine) throw new Error('Model not loaded');
    const r = await complete({ messages: [{ role: 'system', content: system }, { role: 'user', content: user }], temperature: 0.3, max_tokens: maxTokens });
    return (r.choices?.[0]?.message?.content || '').trim();
  });
}

// ---------- Prompts ----------
export const QUERY_INTENTS = ['total_spent', 'total_received', 'list', 'count', 'top_payees', 'top_categories', 'monthly_trend', 'account_balance', 'net_worth', 'advice', 'unsupported'];

export function querySchema(categoryIds) {
  return {
    type: 'object',
    properties: {
      intent: { type: 'string', enum: QUERY_INTENTS },
      payee: { type: 'string' },
      category: { type: 'string', enum: ['', ...categoryIds] },
      account: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
    },
    required: ['intent', 'payee', 'category', 'account', 'from', 'to'],
  };
}

export function queryPrompt({ today, categories, accounts }) {
  return `You turn questions about personal finances into a search. You never answer the question yourself and never invent numbers.
Today is ${today}. Currency is Indian rupees. The Indian financial year runs 1 April to 31 March ("this FY" = the one containing today).
Output JSON with:
- intent: one of ${QUERY_INTENTS.join(', ')}. Use "advice" when the user asks for tips or a judgement about their money: how to save, cut or optimise spending, budgets, whether they overspend. Use "unsupported" only if the question is not about the user's money at all.
- payee: merchant or person name words to search for, lowercase, or "" if none. Do not put category words here.
- category: one category id from the list, or "" if the question names no category.
- account: words from an account name if the question names an account or card, else "".
- from, to: dates as YYYY-MM-DD for the period asked about. If no period is given, use "" for both.
Categories (id: name): ${categories.map((c) => `${c.id}: ${c.name}`).join('; ')}
Accounts: ${accounts.join('; ') || 'none'}
Examples:
Q: how much did I spend on swiggy since july -> {"intent":"total_spent","payee":"swiggy","category":"","account":"","from":"${today.slice(0, 4)}-07-01","to":"${today}"}
Q: groceries last month -> {"intent":"total_spent","payee":"","category":"groceries","account":"","from":"<first day of last month>","to":"<last day of last month>"}
Q: show my amazon orders -> {"intent":"list","payee":"amazon","category":"","account":"","from":"","to":""}
Q: where does my money go -> {"intent":"top_categories","payee":"","category":"","account":"","from":"","to":""}
Q: how can I optimise my spends -> {"intent":"advice","payee":"","category":"","account":"","from":"","to":""}
Q: what's my net worth -> {"intent":"net_worth","payee":"","category":"","account":"","from":"","to":""}`;
}

export function categorySchema(categoryIds, n) {
  return {
    type: 'object',
    properties: { items: { type: 'array', minItems: n, maxItems: n, items: { type: 'object', properties: { i: { type: 'integer' }, category: { type: 'string', enum: ['unknown', ...categoryIds] } }, required: ['i', 'category'] } } },
    required: ['items'],
  };
}
export function categoryPrompt(categories, examples) {
  return `You categorise Indian bank and card transactions. For each numbered merchant, pick the single best category id, or "unknown" if you genuinely cannot tell. Indian context: UPI payments to people's names are usually personal transfers or small local shops; "ATO" or "auto serv" with a fuel surcharge waiver is a petrol pump.
Categories (id: name): ${categories.map((c) => `${c.id}: ${c.name}`).join('; ')}
${examples.length ? 'How this user has categorised similar merchants before:\n' + examples.map((e) => `- ${e.payee} -> ${e.category}`).join('\n') : ''}`;
}

export const SMS_SCHEMA = {
  type: 'object',
  properties: {
    is_transaction: { type: 'boolean' },
    amount: { type: 'number' },
    direction: { type: 'string', enum: ['debit', 'credit'] },
    last4: { type: 'string' },
    merchant: { type: 'string' },
    date: { type: 'string' },
  },
  required: ['is_transaction', 'amount', 'direction', 'last4', 'merchant', 'date'],
};
export const smsPrompt = (today) => `Extract the transaction from an Indian bank SMS. Today is ${today}. is_transaction is false for OTPs, reminders, declined or upcoming payments. amount in rupees as a number. last4 = last 4 digits of the card or account, or "". merchant = who was paid or who paid, or "". date as YYYY-MM-DD.`;

export const advicePrompt = () => `You are a careful personal finance assistant for someone in India. You get a summary of their real spending, worked out by their app.
Give 3 to 5 short, specific suggestions to spend better, each one line starting with "- ". Base every suggestion on the numbers given and quote them; never invent figures, merchants or interest rates.
Prefer: categories that grew, frequent small spends that add up, subscriptions, interest and card fees that can be avoided, and the savings rate. No generic advice, no product recommendations, no disclaimers.`;
