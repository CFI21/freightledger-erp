// Zero-cost AI layer for FreightLedger ERP.
// Tier 1 (always on, no key, no network): rule-based natural-language parsing (nlParse) + heuristic
//   vendor-bill extraction (extractVendorBill) - deterministic and fast.
// Tier 2 (optional, still free): Google Gemini free-tier API key (GEMINI_API_KEY) upgrades the
//   command bar with true language understanding when the rule parser cannot map a command.
// Nothing in the app depends on a paid service; without a key everything still works offline.
import { nlParse } from './ai_extract.mjs';

/** A well-formed Google AI Studio key (AIza + 35 chars). Anything else is ignored (e.g. a stale/invalid value). */
export function geminiKey(env = process.env) {
  const k = String(env.GEMINI_API_KEY || '').trim();
  return /^AIza[0-9A-Za-z_-]{35}$/.test(k) ? k : null;
}

export function aiStatus(env = process.env) {
  const key = !!geminiKey(env);
  const hint = env.GEMINI_API_KEY && !key ? ' GEMINI_API_KEY is set but is not a valid Google AI Studio key format - ignored (rules-only).' : '';
  return {
    mode: key ? 'rules+gemini' : 'rules-only',
    rule_parser: true,
    offline_rules: true,
    cost: 'free',
    llm: key ? { provider: 'gemini', model: env.GEMINI_MODEL || 'gemini-2.0-flash', free_tier: true } : null,
    note: (key
      ? 'Rule parser is the default; Gemini (free tier key) adds language understanding for commands the rules do not cover.'
      : 'Offline rule parser only - no API key, no cost, no data leaves the server. Set GEMINI_API_KEY (free) to enable LLM fallback.') + hint,
  };
}

/** Ask Gemini (free tier) to turn a free-text command into the same shape nlParse() returns. Returns null on any failure. */
async function geminiParse(text, env) {
  const key = geminiKey(env);
  if (!key) return null;
  const model = env.GEMINI_MODEL || 'gemini-2.0-flash';
  const prompt = `You convert a freight-forwarding ERP command into JSON. Reply with JSON only, no markdown.
Fields: action ("CREATE_BILL" | "SOA" | "REVERSE_ACCRUAL" | "PREVIEW_CONTAINER_TARIFF" | "APPLY_CONTAINER_TARIFF" | "CONTAINER_JOURNEY" | "DAMAGE_REPAIR" | "CONTAINER_STATUS" | "AGENT_STOCK" | "GLOBAL_STOCK" | "OWNER_STATEMENT" | "BOOKING_PROJECTION" | "JOB_HOUSE_BILL"), job_no (SHP-#### or null), container_no (ISO 6346 e.g. MSCU1234567 or null), amount (number, 0 if none), currency ("USD"|"AED"|"EUR"), vendor_query (string or null), dates (array of YYYY-MM-DD), charge_hint (OFR|AFR|CLR|TRK|STOR|DET|DEM|THC|DOC), bill_to ("OWNER"|"CUSTOMER"|"BOTH"), office (string or null).
Command: ${JSON.stringify(String(text || '').slice(0, 500))}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 300 } }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const m = txt.match(/\{[\s\S]*\}/);
    if (!m) return null;
    const out = JSON.parse(m[0]);
    return { ...out, _source: 'gemini' };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Does the rule parser understand this command? (false -> try the optional LLM tier) */
function rulesCover(nl, text) {
  const t = String(text || '');
  const hasContainer = /\b([A-Z]{4}\d{7})\b/i.test(t);
  const hasJob = !!nl.job_no;
  if (hasContainer || hasJob) return true;
  if (nl.action === 'SOA' || nl.action === 'REVERSE_ACCRUAL') return true;
  if (/\b(stock|owner|statement|projection|demurrage|detention|damage|repair|journey|hbl|house bill|consol|co-load)\b/i.test(t)) return true;
  if (nl.amount > 0 && nl.vendor_query) return true;
  return false;
}

/** Parse a command: rules first, optional free Gemini fallback when the rules do not cover it. */
export async function parseCommand(text, env = process.env) {
  const nl = await nlParse(String(text || ''));
  nl.source = 'rules';
  if (!rulesCover(nl, text)) {
    const g = await geminiParse(text, env);
    if (g) return { ...nl, ...g, source: 'gemini' };
  }
  return nl;
}
