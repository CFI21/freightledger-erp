// Ops corrections + AI copilot orchestration (wraps ai_extract).
// Skills (natural-language command bar):
//   nvocc_job_house_bill      — HBL / MBL, containers, charges and owner balances for a Job ID
//   nvocc_container_tariff    — preview / apply the demurrage-detention slab tariff for a container
//   nvocc_container_status    — live container status, movements and partner-change history
//   nvocc_container_journey   — container journey from acquisition (purchase / exchange / lease / one-way)
//   nvocc_booking_projection  — upcoming demand vs available stock + purchase / lease / rent / one-way decision
//   nvocc_global_stock        — global container stock & availability by branch / country / region / continent
//   nvocc_agent_stock         — container stock held per agent and branch
//   nvocc_owner_containers    — owner container register with current status
//   nvocc_owner_statement     — owner stock, open balances, charges and settlements
//   nvocc_damage_repair       — damage & repair register with payer / collector roles
//   nvocc_det_exposure        — free-time expiry alerts: containers overdue / due soon with estimated DEM/DET exposure
//   SOA                       — sub-agent statement of account
//   DRAFT_VENDOR_BILL         — draft a vendor bill for a Job ID (default)
import { dec, fmt, today } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { emitEvent } from './events.mjs';
import { nlParse, findPartnerByQuery } from './ai_extract.mjs';
import { parseCommand } from './ai_free.mjs';

export async function fixBestOpenItems(amount, sign, items, desc) {
  return [];
}

const CONTAINER_RE = /\b([A-Z]{4}\d{7})\b/i;
const addDaysStr = (dateStr, n) => { const d = new Date(`${dateStr}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** Natural-language command bar -> NVOCC / container skills, SOA or vendor-bill draft (nothing is posted for drafts). */
export async function copilot(tx, text, user) {
  const nl = await parseCommand(text); // rules first; optional free Gemini tier only when rules do not cover the command
  const raw = String(text || '');
  const lower = raw.toLowerCase();
  const containerNo = (raw.match(CONTAINER_RE) || [])[1]?.toUpperCase() || null;
  const dates = [...raw.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)].map((m) => m[1]);
  nl.container_no = containerNo;
  nl.dates = dates;

  // ---- NVOCC skill: demurrage / detention tariff for a container
  if (containerNo && /(demurrage|detention|dem\/det|d&d|tariff|free\s*time|free\s*days)/i.test(lower)) {
    const mod = await import('./detention_demurrage.mjs');
    const mentionsDem = /demurrage|d&d|dem\/det/.test(lower);
    const mentionsDet = /detention/.test(lower);
    const chargeType = mentionsDem && !mentionsDet ? 'DEMURRAGE' : 'DETENTION';
    const portMatch = raw.match(/\b(?:port|at|via)\s+([A-Za-z]{3,5})\b/i);
    const countryMatch = raw.match(/\b(?:country|in)\s+([A-Za-z]{2})\b/i);
    const billTo = /\bboth\b/i.test(lower) ? 'BOTH' : /\bcustomer\b|\bconsignee\b/i.test(lower) ? 'CUSTOMER' : 'OWNER';
    const params = {
      container_no: containerNo, charge_type: chargeType, start_date: dates[0], end_date: dates[1], free_days: '',
      port_code: portMatch ? portMatch[1].toUpperCase() : '', country_code: countryMatch ? countryMatch[1].toUpperCase() : '',
      bill_to: billTo, shipment_id: nl.job_no || undefined,
    };
    if (/\b(apply|post|charge|bill)\b/i.test(lower)) {
      const res = await mod.applyDetentionDemurrageTariff(tx, params, user);
      const legs = [];
      if (res.charge) legs.push(`owner ${res.owner?.owner_code || ''}`.trim());
      if (res.customer_charge) legs.push(`customer SELL ${res.customer_charge.charge_code} ${res.customer_charge.amount}${res.customer_fx?.converted ? ` ${res.customer_fx.job_currency}` : ''}`);
      const fxMsg = res.customer_fx?.converted ? ` (converted from ${res.customer_fx.tariff_currency} ${res.customer_fx.tariff_amount} × ${res.customer_fx.fx})` : '';
      return {
        intent: 'APPLY_CONTAINER_TARIFF', skill: 'nvocc_container_tariff', title: 'Apply container DEM/DET tariff',
        message: `${res.application.applied_no}: ${res.quote.charge_type} tariff ${res.quote.country_code}/${res.quote.port_code} on ${containerNo} — ${res.quote.free_days} free day(s), ${res.quote.chargeable_days} chargeable day(s), total ${res.quote.total} ${res.quote.currency}. ${res.posted ? `Posted to ${legs.join(' + ') || 'ledger'}.${fxMsg}` : (res.reason || 'Quoted only — not posted.')}`,
        params, application: res.application, quote: res.quote, charge: res.charge || null, customer_charge: res.customer_charge || null, customer_fx: res.customer_fx || null, bill_to: res.bill_to, posted: res.posted,
      };
    }
    const preview = await mod.previewContainerTariff(tx, params);
    return {
      intent: 'PREVIEW_CONTAINER_TARIFF', skill: 'nvocc_container_tariff', title: 'Container DEM/DET tariff preview',
      message: `${containerNo} → ${preview.country_code}/${preview.port_code} ${preview.charge_type} tariff: ${preview.free_days} free day(s), ${preview.chargeable_days} chargeable day(s), total ${preview.total} ${preview.currency}. Say "apply" to post it to the owner, or "apply and bill customer" to bill the customer on the Job ID.`,
      params, preview,
    };
  }

  // ---- NVOCC skill: container journey — starts at acquisition (purchase / exchange / lease / one-way lease)
  if (/\bjourney\b/i.test(lower) || (containerNo && /\b(purchase|exchange|one[\s-]?way|lease)\b/i.test(lower) && /\b(acqui|start|begin|open|register|new)\b/i.test(lower))) {
    const mod = await import('./containers.mjs');
    if (!containerNo) fail(422, 'container number is required for a container journey');
    const acq = /\bone[\s-]?way\b/i.test(lower) ? 'ONE_WAY' : /\bexchange\b|\bswap\b/i.test(lower) ? 'EXCHANGE' : /\bpurchas|\bbuy\b/i.test(lower) ? 'PURCHASE' : /\blease\b/i.test(lower) ? 'LEASE' : null;
    if (acq && /\b(start|begin|open|acquire|register|new|by|on)\b/i.test(lower)) {
      let partnerQuery = (raw.match(/\b(?:from|lessor|seller|partner|owner)\s+(.+)$/i) || [])[1] || '';
      partnerQuery = partnerQuery.replace(/\b\d{4}-\d{2}-\d{2}\b.*$/, '').replace(/\b(?:at|in|on|by|for|as of)\b.*$/i, '').trim();
      const partner = partnerQuery ? await findPartnerByQuery(tx, partnerQuery) : null;
      const params = {
        container_no: containerNo, acquisition_type: acq, acquisition_date: dates[0] || null,
        partner_id: partner?.id || null, acquisition_ref: (raw.match(/\bref\s+([A-Za-z0-9-]+)/i) || [])[1] || null,
      };
      const res = await mod.startContainerJourney(tx, params, user);
      const label = res.acquisition.label || acq;
      return {
        intent: 'START_CONTAINER_JOURNEY', skill: 'nvocc_container_journey', title: `Start container journey ${containerNo}`,
        message: `${containerNo}: journey started by ${label}${res.acquisition.partner_code ? ` from ${res.acquisition.partner_code}` : ''}${res.acquisition.owner_code ? ` (owner ${res.acquisition.owner_code})` : ''}; ${res.timeline.length} journey event(s).`,
        journey: res, container: res.container, acquisition: res.acquisition, timeline: res.timeline,
      };
    }
    const j = await mod.containerJourney(tx, containerNo);
    return {
      intent: 'CONTAINER_JOURNEY', skill: 'nvocc_container_journey', title: `Container journey ${containerNo}`,
      message: `${containerNo}: ${j.acquisition.label ? `acquired by ${j.acquisition.label} on ${j.acquisition.date || '—'}` : 'acquisition origin not recorded'}; now ${String(j.current.stage).replace(/_/g, ' ')} at ${j.current.office_code || '—'}; ${j.timeline.length} journey event(s).`,
      journey: j, container: j.container, acquisition: j.acquisition, timeline: j.timeline,
    };
  }

  // ---- NVOCC skill: damage & repair register (never hijacks a bill-draft instruction for a job)
  const wantsBillDraft = Boolean(nl.job_no) && /\b(post|bill|invoice|draft)\b/i.test(lower) && !containerNo;
  if (/\bdamage\b|\brepair\b/i.test(lower) && !wantsBillDraft && (containerNo || /(report|register|record|summary|history)/i.test(lower))) {
    const mod = await import('./container_damage.mjs');
    const c = containerNo ? await tx.one(`SELECT * FROM cntr_containers WHERE container_no=$1`, [containerNo]) : null;
    if (containerNo && !c) fail(404, `container ${containerNo} not found`);
    const records = await mod.listDamageRepairs(tx, { container_id: c?.id, limit: 20 });
    const summary = await mod.damageSummaryReport(tx);
    return {
      intent: 'DAMAGE_REPAIR', skill: 'nvocc_damage_repair', title: 'Damage & repair register',
      message: `${records.length} damage/repair record(s)${containerNo ? ` for ${containerNo}` : ''} — cost total ${summary.by_owner.reduce((a, o) => a + o.cost_total, 0)}, revenue total ${summary.by_owner.reduce((a, o) => a + o.revenue_total, 0)}.`,
      records, summary,
    };
  }

  // ---- NVOCC skill: container status / movements / partner history
  if (containerNo) {
    const mod = await import('./containers.mjs');
    const c = await tx.one(
      `SELECT c.*, o.code office_code, d.code depot_code, a.code agent_code,
              op.code owner_partner_code, s.job_no
         FROM cntr_containers c
         LEFT JOIN offices o ON o.id=c.current_office_id
         LEFT JOIN cntr_depots d ON d.id=c.current_depot_id
         LEFT JOIN partners a ON a.id=c.current_agent_id
         LEFT JOIN partners op ON op.id=c.owner_partner_id
         LEFT JOIN shipments s ON s.id=c.shipment_id
        WHERE c.container_no=$1`,
      [containerNo]
    );
    if (!c) fail(404, `container ${containerNo} not found`);
    const history = await mod.listPartnerHistory(tx, { container_id: c.id, limit: 10 });
    const movements = await tx.q(
      `SELECT movement_type, move_date, reference_no, notes FROM cntr_movements WHERE container_id=$1 ORDER BY id DESC LIMIT 5`,
      [c.id]
    );
    return {
      intent: 'CONTAINER_STATUS', skill: 'nvocc_container_status', title: `Container ${containerNo}`,
      message: `${containerNo} is ${c.status.replace(/_/g, ' ')} at ${c.office_code || '—'}${c.depot_code ? ` / ${c.depot_code}` : ''}; owner ${c.owner_partner_code || '—'}, holder ${c.agent_code || '—'}, job ${c.job_no || '—'}${c.owner_stock_since ? `, owner stock since ${String(c.owner_stock_since).slice(0, 10)}` : ''}.`,
      container: c, movements, partner_history: history,
    };
  }

  // ---- NVOCC skill: booking projection — upcoming demand vs available stock + purchase / lease / rent / one-way decision
  if (/\b(booking\s+projection|container\s+projection|demand\s+projection|sourcing\s+decision|projection\s+(?:with|of|for)\s+(?:surplus|stock|booking|container)|(?:purchase|buy)\s+or\s+(?:lease|rent)|lease\s+or\s+(?:rent|buy|purchase)|surplus\s+(?:stock|containers?)|available\s+stock\s+(?:for|vs)\s+booking)/i.test(lower)) {
    const mod = await import('./container_projection.mjs');
    const nextDays = lower.match(/\b(?:next|coming|following)\s+(\d{1,3})\s*days?\b/) || lower.match(/\bfor\s+(\d{1,3})\s*days?\b/);
    const holdDays = lower.match(/\bhold(?:ing)?\s+(?:for\s+)?(\d{1,3})\s*days?\b/) || lower.match(/\b(\d{1,3})\s*days?\s+(?:need|requirement|hire|use)\b/);
    const params = {};
    if (dates[0]) params.from_date = dates[0];
    if (dates[1]) params.to_date = dates[1];
    if (!dates[0] && !dates[1] && nextDays) params.to_date = addDaysStr(today(), Number(nextDays[1]));
    if (holdDays) params.holding_days = Number(holdDays[1]);
    const projection = await mod.bookingProjection(tx, params);
    const s = projection.summary;
    const decisions = Object.entries(s.by_decision).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(', ') || 'none';
    return {
      intent: 'BOOKING_PROJECTION', skill: 'nvocc_booking_projection', title: 'Booking projection & sourcing decision',
      message: `${s.demand_jobs} upcoming job(s) need ${s.required} container(s): ${s.assigned} already assigned, ${s.demand} to source. Available stock ${s.available_now} (+${s.expected_releases} expected release(s)) → surplus ${s.surplus}, shortfall ${s.shortfall} (coverage ${s.coverage_pct}%). Sourcing: ${decisions}.`,
      params, projection,
    };
  }

  // ---- NVOCC skill: global container stock & availability by branch / country / region / continent
  if (/\b(global\s+(container\s+)?stock|worldwide\s+(container\s+)?stock|global\s+availab\w*|(stock|availab\w*)\s+(by|per|across|in)\s+(branch|country|countries|region|continent)|(branch|country|region|continent)\s+(stock|availab\w*))\b/i.test(lower)) {
    const mod = await import('./containers.mjs');
    const report = await mod.globalStockReport(tx, {});
    const t = report.totals;
    return {
      intent: 'GLOBAL_STOCK', skill: 'nvocc_global_stock', title: 'Global container stock & availability',
      message: `${t.containers} active container(s): ${t.available} available, ${t.allocated} allocated, ${t.blocked} blocked; ${t.in_owner_stock} in owner stock. Across ${report.by_continent.length} continent(s), ${report.by_region.length} region(s), ${report.by_country.length} country(ies), ${report.by_branch.length} branch row(s).`,
      report,
    };
  }

  // ---- NVOCC skill: agent container stock
  if (/\bagent\s+(container\s+)?stock\b|\bstock\s+by\s+agent\b/i.test(lower)) {
    const mod = await import('./containers.mjs');
    const agents = await mod.agentStockReport(tx);
    return {
      intent: 'AGENT_STOCK', skill: 'nvocc_agent_stock', title: 'Agent container stock',
      message: `${agents.reduce((a, x) => a + x.total, 0)} container(s) held across ${agents.length} agent/branch row(s).`,
      agents,
    };
  }

  // ---- NVOCC skill: owner container register / owner stock
  if (/\bowner\s+(container|stock)/i.test(lower)) {
    const mod = await import('./containers.mjs');
    const containers = await mod.listOwnerContainers(tx, { limit: 50 });
    return {
      intent: 'OWNER_CONTAINERS', skill: 'nvocc_owner_containers', title: 'Owner container register',
      message: `${containers.length} owner container(s) with current status.`,
      containers,
    };
  }

  // ---- NVOCC skill: owner statement (container owner, not sub-agent SOA)
  if (/\bowner\s+statement\b/i.test(lower)) {
    const mod = await import('./container_owners.mjs');
    const query = (raw.match(/owner\s+statement(?:\s+for)?\s+(.+)$/i) || [])[1]?.trim();
    const partner = query ? await findPartnerByQuery(tx, query) : null;
    const owner = partner
      ? await tx.one(`SELECT * FROM cntr_owners WHERE partner_id=$1`, [partner.id])
      : await tx.one(`SELECT * FROM cntr_owners WHERE owner_code=$1`, [String(query || '').toUpperCase()]);
    if (!owner) fail(422, `Could not resolve container owner from: ${query || '(missing)'}`);
    const statement = await mod.ownerStatement(tx, { owner_id: owner.id });
    return {
      intent: 'OWNER_STATEMENT', skill: 'nvocc_owner_statement', title: `Owner statement ${owner.owner_code}`,
      message: `Owner ${owner.owner_code}: ${statement.stock.total} container(s) in the register; open balances ${JSON.stringify(statement.open_balances)}.`,
      statement,
    };
  }

  // ---- NVOCC skill: lease accrual — monthly lease rent per container from owner daily rate and holding days
  if ((/\b(?:accrue|accrual|post)\b[^.]{0,24}\blease\b|\blease\s+(?:rent\s+)?accrual\b|\blease\s+rent\b/i.test(lower)) && !/\bjourney\b/i.test(lower)) {
    const mod = await import('./lease_accrual.mjs');
    const ym = text.match(/\b(20\d{2})-(0[1-9]|1[0-2])(?:-\d{2})?\b/);
    const mdY = text.match(/\b(0?[1-9]|1[0-2])\/(20\d{2})\b/);
    const period = ym ? `${ym[1]}-${ym[2]}` : mdY ? `${mdY[2]}-${String(mdY[1]).padStart(2, '0')}` : undefined;
    const doPost = /\b(?:accrue|accrual|post)\b/i.test(lower) && !/\b(?:preview|show|report|accrued)\b/i.test(lower);
    if (doPost) {
      const out = await mod.postLeaseAccrual(tx, { period }, user);
      return { intent: 'LEASE_ACCRUAL_POST', skill: 'nvocc_lease_accrual', title: 'Lease accrual posted', message: `Lease accrual ${out.period}: ${out.posted} charge(s) posted, total ${out.total_amount} ${out.charges[0]?.currency || ''}; ${out.already_accrued} already accrued, ${out.skipped} skipped.`, result: out };
    }
    const pv = await mod.previewLeaseAccrual(tx, { period });
    return { intent: 'LEASE_ACCRUAL_PREVIEW', skill: 'nvocc_lease_accrual', title: 'Lease accrual preview', message: `Lease accrual ${pv.period} (${pv.from_date}..${pv.to_date}): ${pv.summary.chargeable} container(s), ${pv.summary.days} day(s), ${pv.summary.total_amount} to accrue; ${pv.summary.already_accrued} already accrued, ${pv.summary.skipped} skipped.`, preview: pv };
  }

  // ---- NVOCC skill: free-time expiry alerts — containers overdue or due soon with estimated DEM/DET exposure
  if (/\b(free[\s-]?time|det(?:ention)?\s*exposure|exposure|dem\/det\s+(?:alert|exposure|risk)|overdue\s+containers?|containers?\s+(?:are\s+)?(?:overdue|due\s+soon|expiring)|(?:alert|alerting|alerts)\s+(?:for|on|about)\s+(?:free|det))/i.test(lower)) {
    const mod = await import('./detention_demurrage.mjs');
    const within = lower.match(/\b(?:within|next)\s+(\d{1,3})\s*days?\b/);
    const params = {};
    if (within) params.within_days = Number(within[1]);
    if (dates[0]) params.as_of = dates[0];
    const ex = await mod.freeTimeExposure(tx, params);
    const top = ex.containers.slice(0, 5).map((x) => `${x.container_no} (${x.overdue ? `overdue ${x.overdue_days}d` : `${x.days_left}d left`}, ~${x.estimated_exposure_usd} USD)`).join(', ');
    return {
      intent: 'DET_EXPOSURE', skill: 'nvocc_det_exposure', title: 'Free-time expiry — DEM/DET exposure',
      message: `${ex.count} container(s) overdue or due within ${ex.within_days} day(s) as of ${ex.as_of}: ${ex.overdue_count} overdue, ${ex.due_soon_count} due soon; estimated exposure ${ex.total_exposure_usd} USD (overdue ${ex.overdue_exposure_usd} USD).${top ? ` Top: ${top}.` : ''}`,
      params, exposure: ex,
    };
  }

  if (nl.job_no && /(hbl|house\s*b\/?l|house\s*bill|nvocc|mbl|master\s*bill|consol|co-?load)/i.test(lower)) {
    const s = await tx.one(
      `SELECT s.*, p.name customer_name, o.code office_code
         FROM shipments s JOIN partners p ON p.id=s.customer_id JOIN offices o ON o.id=s.office_id
        WHERE s.job_no=$1`,
      [nl.job_no]
    );
    if (!s) fail(422, `Shipment ${nl.job_no} not found`);
    const containers = await tx.q(
      `SELECT container_no, container_type, status, owner_partner_id, current_agent_id
         FROM cntr_containers WHERE shipment_id=$1 ORDER BY container_no`,
      [s.id]
    );
    const charges = await tx.q(
      `SELECT layer, COALESCE(SUM(amount),0) total, COUNT(*)::int lines
         FROM shipment_charges WHERE shipment_id=$1 AND status <> 'CANCELLED' GROUP BY layer ORDER BY layer`,
      [s.id]
    );
    const ownerCharges = await tx.q(
      `SELECT charge_type, direction, COALESCE(SUM(amount - settled_amount),0) open_balance, COUNT(*)::int lines
         FROM cntr_owner_charges WHERE shipment_id=$1 GROUP BY charge_type, direction ORDER BY charge_type`,
      [s.id]
    );
    return {
      intent: 'NVOCC_JOB', skill: 'nvocc_job_house_bill', title: `NVOCC job ${s.job_no} — HBL / MBL`,
      message: `${s.job_no} (${s.service_type}) for ${s.customer_name}: HBL ${s.hbl_no || '—'} / MBL ${s.mbl_no || '—'}, ${containers.length} container(s) linked, charges ${charges.map((c) => `${c.layer} ${c.total}`).join(', ') || '—'}.`,
      shipment: s, containers, charges, owner_charges: ownerCharges,
    };
  }

  if (nl.action === 'SOA') {
    const name = (text.match(/(?:for|of)\s+(.*?)(?:\s+partner|\s+and\b|$)/i) || [])[1] || text;
    const p = await findPartnerByQuery(tx, name);
    if (!p) fail(422, `Could not resolve partner from: ${name}`);
    const soa = await (await import('./interoffice.mjs')).subAgentSoa(tx, p.id, today());
    return { intent: 'SOA', params: nl, drafted: false, soa, message: `SOA for ${p.name}: partner owes us ${soa.totals_usd.due_to_us}, we owe partner ${soa.totals_usd.due_from_us}; net offsettable ${soa.totals_usd.net_offsettable} (${soa.totals_usd.net_direction}). Use "Post netting" to settle both sides in one voucher.`, netting_plan: soa.netting_plan };
  }
  const s = await tx.one(`SELECT * FROM shipments WHERE job_no=$1`, [nl.job_no]);
  if (!s) fail(422, `Shipment ${nl.job_no || '(missing)'} not found`);
  const vendor = nl.vendor_query ? await findPartnerByQuery(tx, nl.vendor_query) : null;
  const office = nl.office ? await tx.one(`SELECT * FROM offices WHERE LOWER(name) LIKE $1 OR LOWER(code)=LOWER($2)`, [`%${nl.office.toLowerCase()}%`, nl.office]) : null;
  const amount = fmt(dec(nl.amount || 0));
  if (dec(amount) <= 0n) fail(422, 'Could not parse an amount');
  const draft = { kind: 'VENDOR_BILL', vendor_id: vendor?.id || null, vendor_name: vendor?.name || null, bill_no: `NL-${Date.now().toString().slice(-6)}`, bill_date: today(), currency: nl.currency, fx_rate: '1', job_no: s.job_no, shipment_id: s.id, office_id: office?.id || s.office_id, office_name: office?.name || null, lines: [{ charge_code: nl.charge_hint, description: `${nl.charge_hint} freight per instruction`, amount: Number(amount) }], reverse_accrual: nl.reverse_accrual };
  return { intent: 'DRAFT_VENDOR_BILL', params: nl, drafted: true, resolved: { shipment: s.job_no, vendor: vendor?.name || null, office: office?.name || null }, draft, confidence: vendor && s ? 0.94 : 0.62, message: `Drafted: ${nl.currency} ${amount} ${nl.charge_hint} bill from ${vendor?.name || 'UNRESOLVED VENDOR'} for ${s.job_no}${office ? ' under ' + office.name : ''}${nl.reverse_accrual ? ' — will auto-reverse accrual' : ''}. Review and confirm to post.` };
}

export async function copilotConfirm(tx, draft, user) {
  if (!draft?.vendor_id || !draft?.shipment_id) fail(422, 'draft requires vendor_id and shipment_id');
  if (draft.office_id) await tx.run(`UPDATE shipments SET office_id=$2 WHERE id=$1`, [draft.shipment_id, draft.office_id]);
  const result = await emitEvent(tx, { event_type: 'VENDOR_BILL', shipment_id: draft.shipment_id, office_id: draft.office_id, payload: { vendor_id: draft.vendor_id, bill_no: draft.bill_no, bill_date: draft.bill_date, currency: draft.currency, fx_rate: draft.fx_rate || '1', lines: draft.lines }, user });
  return result;
}
