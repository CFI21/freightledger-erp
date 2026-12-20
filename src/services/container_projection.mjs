// Booking projection: upcoming container demand vs available stock (surplus / shortfall)
// and a sourcing decision per shortfall — PURCHASE, LEASE, RENT or ONE-WAY lease.
import { fmt, today } from '../core/dec.mjs';
import { fail } from '../core/db.mjs';
import { fxRate } from '../core/gl.mjs';
import { parseContainerNumbers } from './containers.mjs';

const AVAILABLE_STATUSES = ['AVAILABLE', 'AT_DEPOT', 'EMPTY_RETURNED'];
const ALLOCATED_STATUSES = ['GATED_OUT', 'IN_TRANSIT', 'AT_CUSTOMS', 'AT_FACILITY'];
const MODE_LABEL = { USE_STOCK: 'Use available stock', PURCHASE: 'Purchase', LEASE: 'Lease', RENT: 'Rent', ONE_WAY: 'One-way lease' };
const MODE_ORDER = { PURCHASE: 0, LEASE: 1, ONE_WAY: 2, RENT: 3 };
const DEFAULT_PURCHASE_COST = { '20GP': 2800, '40GP': 3600, '40HC': 3900, '45HC': 4300, '20RF': 9500, '40RF': 12000, 'LCL': 2500, 'OTHER': 3500 };
const DEFAULT_LEASE_RATE = 25;

const d10 = (v) => (!v ? null : (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)));
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const addDays = (dateStr, n) => { const d = new Date(`${dateStr}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const numOrNull = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const pct = (part, whole) => (whole > 0 ? Math.min(100, Math.round((part / whole) * 1000) / 10) : 100);
const label = (mode) => MODE_LABEL[mode] || mode;

function emptyAgg(extra = {}) {
  return { ...extra, required: 0, assigned: 0, demand: 0, available: 0, expected_releases: 0, in_owner_stock: 0 };
}
function finishAgg(a) {
  const supply = a.available + a.expected_releases;
  return {
    ...a,
    supply,
    surplus: Math.max(0, supply - a.demand),
    shortfall: Math.max(0, a.demand - supply),
    coverage_pct: pct(Math.min(supply, a.demand), a.demand),
  };
}
function rollup(groups, keyFn, extraFn) {
  const map = new Map();
  for (const g of groups) {
    const key = keyFn(g);
    if (!map.has(key)) map.set(key, emptyAgg(extraFn(g)));
    const a = map.get(key);
    a.required += g.required; a.assigned += g.assigned; a.demand += g.demand;
    a.available += g.available; a.expected_releases += g.expected_releases; a.in_owner_stock += g.in_owner_stock;
  }
  return [...map.values()].map(finishAgg).sort((x, y) => y.shortfall - x.shortfall || y.demand - x.demand || y.available - x.available);
}

/** Project container demand from upcoming jobs against available stock and recommend how to source any shortfall. */
export async function bookingProjection(tx, q = {}) {
  const fromDate = isDate(q.from_date) ? q.from_date : today();
  const toDate = isDate(q.to_date) ? q.to_date : addDays(fromDate, 90);
  if (toDate < fromDate) fail(422, 'to_date must be on or after from_date');
  const holdingDays = Math.max(1, Math.round(numOrNull(q.holding_days) ?? 30));
  const leaseMinDays = Math.max(0, Math.round(numOrNull(q.lease_min_days) ?? 30));
  const oneWayDays = Math.max(1, Math.round(numOrNull(q.one_way_days) ?? 14));
  const rentPremiumPct = Math.max(0, numOrNull(q.rent_premium_pct) ?? 25);
  const fOffice = q.office_id === undefined || q.office_id === null || q.office_id === "" ? null : Number(q.office_id);

  // ---- supply: available stock now + containers expected to be released when their job's ETA falls in the window
  const availRows = await tx.q(
    `SELECT c.id, c.container_type, c.status, c.owner_stock_since,
            c.current_office_id office_id, o.code office_code, o.name office_name,
            COALESCE(NULLIF(UPPER(TRIM(o.country)), ''), NULLIF(UPPER(TRIM(doff.country)), ''), 'UN') country_code,
            g.country_name, g.region_code, g.region_name, g.continent_code, g.continent_name
       FROM cntr_containers c
       LEFT JOIN offices o ON o.id=c.current_office_id
       LEFT JOIN cntr_depots d ON d.id=c.current_depot_id
       LEFT JOIN offices doff ON doff.id=d.office_id
       LEFT JOIN geo_country_map g
              ON g.country_code = COALESCE(NULLIF(UPPER(TRIM(o.country)), ''), NULLIF(UPPER(TRIM(doff.country)), ''))
      WHERE c.status IN ('AVAILABLE','AT_DEPOT','EMPTY_RETURNED')`
  );
  const releaseRows = await tx.q(
    `SELECT c.id, c.container_type, c.current_office_id office_id, o.code office_code, o.name office_name,
            COALESCE(NULLIF(UPPER(TRIM(o.country)), ''), NULLIF(UPPER(TRIM(doff.country)), ''), 'UN') country_code,
            g.country_name, g.region_code, g.region_name, g.continent_code, g.continent_name,
            s.job_no, s.eta
       FROM cntr_containers c
       JOIN shipments s ON s.id=c.shipment_id
       LEFT JOIN offices o ON o.id=c.current_office_id
       LEFT JOIN cntr_depots d ON d.id=c.current_depot_id
       LEFT JOIN offices doff ON doff.id=d.office_id
       LEFT JOIN geo_country_map g
              ON g.country_code = COALESCE(NULLIF(UPPER(TRIM(o.country)), ''), NULLIF(UPPER(TRIM(doff.country)), ''))
      WHERE c.status IN ('GATED_OUT','IN_TRANSIT','AT_CUSTOMS','AT_FACILITY')
        AND s.status NOT IN ('CLOSED','CANCELLED')
        AND s.eta IS NOT NULL AND s.eta >= $1::date AND s.eta <= $2::date`,
    [fromDate, toDate]
  );

  // ---- demand: upcoming jobs in the window and the containers they need
  const jobRows = await tx.q(
    `SELECT s.id shipment_id, s.job_no, s.service_type, s.status, s.office_id,
            s.container_no s_container_no, s.container_type s_container_type,
            s.etd s_etd, s.eta s_eta, s.pol, s.pod, s.origin, s.destination, s.created_at,
            o.code office_code, o.name office_name,
            COALESCE(NULLIF(UPPER(TRIM(o.country)), ''), 'UN') country_code,
            g.country_name, g.region_code, g.region_name, g.continent_code, g.continent_name,
            p.code customer_code, p.name customer_name,
            b.booking_date, b.container_no b_container_no,
            bd.container_no bd_container_no, bd.container_type bd_container_type, bd.etd bd_etd
       FROM shipments s
       JOIN offices o ON o.id=s.office_id
       JOIN partners p ON p.id=s.customer_id
       LEFT JOIN geo_country_map g ON g.country_code = NULLIF(UPPER(TRIM(o.country)), '')
       LEFT JOIN LATERAL (SELECT booking_date, container_no FROM bookings b WHERE b.shipment_id=s.id ORDER BY b.id DESC LIMIT 1) b ON TRUE
       LEFT JOIN shipment_booking_details bd ON bd.shipment_id=s.id
      WHERE s.status NOT IN ('CLOSED','CANCELLED','QUOTE')
      ORDER BY s.id`
  );
  const linkedRows = await tx.q(
    `SELECT shipment_id, container_type, COUNT(*)::int qty
       FROM cntr_containers WHERE shipment_id IS NOT NULL
      GROUP BY shipment_id, container_type`
  );
  const linkedMap = new Map();
  for (const r of linkedRows) {
    if (!linkedMap.has(Number(r.shipment_id))) linkedMap.set(Number(r.shipment_id), { total: 0, byType: {} });
    const l = linkedMap.get(Number(r.shipment_id));
    const t = r.container_type || 'OTHER';
    l.total += Number(r.qty);
    l.byType[t] = (l.byType[t] || 0) + Number(r.qty);
  }

  const jobs = [];
  for (const r of jobRows) {
    const demandDate = d10(r.s_etd) || d10(r.bd_etd) || d10(r.booking_date) || d10(r.created_at);
    if (!demandDate || demandDate < fromDate || demandDate > toDate) continue;
    const linked = linkedMap.get(Number(r.shipment_id)) || { total: 0, byType: {} };
    const parsed = parseContainerNumbers(r.s_container_no, r.b_container_no, r.bd_container_no);
    const requiredByType = {};
    const assignedByType = {};
    let source;
    if (linked.total > 0) {
      source = 'LINKED_CONTAINER';
      for (const [t, n] of Object.entries(linked.byType)) { requiredByType[t] = n; assignedByType[t] = n; }
    } else if (parsed.length > 0) {
      source = 'BOOKING_TEXT';
      const t = String(r.bd_container_type || r.s_container_type || '40GP').toUpperCase();
      requiredByType[t] = parsed.length;
    } else if (r.service_type === 'OCEAN_FCL') {
      source = 'FCL_PLANNED';
      const t = String(r.s_container_type || r.bd_container_type || '40GP').toUpperCase();
      requiredByType[t] = 1;
    } else {
      continue; // no container demand (AIR / LCL / ROAD / WMS / customs without container numbers)
    }
    const openByType = {};
    for (const [t, n] of Object.entries(requiredByType)) {
      const open = Math.max(0, n - (assignedByType[t] || 0));
      if (open > 0) openByType[t] = open;
    }
    const required = Object.values(requiredByType).reduce((a, b) => a + b, 0);
    const assigned = Object.values(assignedByType).reduce((a, b) => a + b, 0);
    const open = Math.max(0, required - assigned);
    const podCountry = r.pod ? String(r.pod).trim().toUpperCase().slice(0, 2) : null;
    jobs.push({
      shipment_id: r.shipment_id, job_no: r.job_no, service_type: r.service_type, status: r.status,
      customer_code: r.customer_code, customer_name: r.customer_name,
      office_id: r.office_id, office_code: r.office_code, office_name: r.office_name,
      country_code: r.country_code, country_name: r.country_name || r.country_code,
      region_code: r.region_code || 'UNK', region_name: r.region_name || 'Unassigned',
      continent_code: r.continent_code || 'UNK', continent_name: r.continent_name || 'Unassigned',
      demand_date: demandDate, etd: d10(r.s_etd) || d10(r.bd_etd), eta: d10(r.s_eta),
      origin: r.origin || null, destination: r.destination || null, pol: r.pol || null, pod: r.pod || null,
      required, assigned, open, types: Object.keys(requiredByType), source,
      one_way_lane: Boolean(podCountry && podCountry !== r.country_code),
      by_type: requiredByType, open_by_type: openByType, assigned_by_type: assignedByType,
    });
  }

  // ---- group everything by branch × container type
  const groupKey = (officeId, type) => `${officeId || 0}|${type}`;
  const groups = new Map();
  const ensureGroup = (officeId, type, meta) => {
    const key = groupKey(officeId, type);
    if (!groups.has(key)) {
      groups.set(key, emptyAgg({
        office_id: officeId || null, office_code: meta.office_code || 'UNASSIGNED', office_name: meta.office_name || 'Unassigned branch',
        country_code: meta.country_code || 'UN', country_name: meta.country_name || meta.country_code || 'Unassigned',
        region_code: meta.region_code || 'UNK', region_name: meta.region_name || 'Unassigned',
        continent_code: meta.continent_code || 'UNK', continent_name: meta.continent_name || 'Unassigned',
        container_type: type || 'OTHER', one_way_lane: false,
      }));
    }
    return groups.get(key);
  };
  for (const j of jobs) {
    if (fOffice != null && Number(j.office_id) !== fOffice) continue;
    for (const [t, n] of Object.entries(j.by_type)) {
      const g = ensureGroup(j.office_id, t, j);
      g.required += n;
      g.assigned += j.assigned_by_type[t] || 0;
      g.demand += j.open_by_type[t] || 0;
      if (j.one_way_lane && (j.open_by_type[t] || 0) > 0) g.one_way_lane = true;
    }
  }
  for (const a of availRows) {
    if (fOffice != null && Number(a.office_id) !== fOffice) continue;
    const g = ensureGroup(a.office_id, a.container_type, a);
    g.available += 1;
    if (a.owner_stock_since) g.in_owner_stock += 1;
  }
  for (const r of releaseRows) {
    if (fOffice != null && Number(r.office_id) !== fOffice) continue;
    const g = ensureGroup(r.office_id, r.container_type, r);
    g.expected_releases += 1;
  }

  // ---- indicative sourcing cost assumptions (USD)
  const paramPurchase = numOrNull(q.purchase_cost);
  const paramLease = numOrNull(q.lease_daily_rate);
  const paramRent = numOrNull(q.rent_daily_rate);
  const paramOneWay = numOrNull(q.one_way_cost);
  if (paramPurchase !== null && paramPurchase < 0) fail(422, 'purchase_cost cannot be negative');
  if (paramLease !== null && paramLease < 0) fail(422, 'lease_daily_rate cannot be negative');
  if (paramRent !== null && paramRent < 0) fail(422, 'rent_daily_rate cannot be negative');
  if (paramOneWay !== null && paramOneWay < 0) fail(422, 'one_way_cost cannot be negative');

  let leaseDailyRate = paramLease;
  let leaseRateSource = 'param';
  if (leaseDailyRate === null) {
    const owners = await tx.q(`SELECT daily_lease_rate, currency FROM cntr_owners WHERE active=TRUE AND daily_lease_rate > 0`);
    let best = null;
    for (const o of owners) {
      let fx = 1;
      if (o.currency && o.currency !== 'USD') {
        try { fx = Number(await fxRate(tx, o.currency, 'USD', today())); } catch { fx = 1; }
      }
      const usd = Number(fmt(o.daily_lease_rate)) * fx;
      if (usd > 0 && (best === null || usd < best)) best = usd;
    }
    if (best !== null) { leaseDailyRate = round2(best); leaseRateSource = 'owners'; }
    else { leaseDailyRate = DEFAULT_LEASE_RATE; leaseRateSource = 'default'; }
  }
  const rentDailyRate = paramRent !== null ? paramRent : round2(leaseDailyRate * (1 + rentPremiumPct / 100));

  const histRows = await tx.q(
    `SELECT container_type, acquisition_type, AVG(acquisition_cost) avg_cost, COUNT(*)::int n
       FROM cntr_containers
      WHERE acquisition_type IN ('PURCHASE','ONE_WAY') AND acquisition_cost > 0
      GROUP BY container_type, acquisition_type`
  );
  const histPurchase = {}, histOneWay = {};
  for (const r of histRows) {
    const avg = Number(r.avg_cost);
    if (!Number.isFinite(avg) || avg <= 0) continue;
    if (r.acquisition_type === 'PURCHASE') histPurchase[r.container_type] = round2(avg);
    else histOneWay[r.container_type] = round2(avg);
  }
  const allTypes = [...new Set([...Object.keys(DEFAULT_PURCHASE_COST), ...Object.keys(histPurchase), ...Object.keys(histOneWay), ...[...groups.values()].map((g) => g.container_type)])];
  const purchaseCost = {}, oneWayCost = {};
  for (const t of allTypes) {
    purchaseCost[t] = paramPurchase !== null ? paramPurchase : (histPurchase[t] ?? DEFAULT_PURCHASE_COST[t] ?? DEFAULT_PURCHASE_COST.OTHER);
    oneWayCost[t] = paramOneWay !== null ? paramOneWay : (histOneWay[t] ?? round2(leaseDailyRate * oneWayDays));
  }

  const groupList = [...groups.values()].map(finishAgg);
  const leaseTotal = round2(leaseDailyRate * Math.max(holdingDays, leaseMinDays));
  const rentTotal = round2(rentDailyRate * holdingDays);

  const costOptions = (type) => {
    const pc = purchaseCost[type] ?? DEFAULT_PURCHASE_COST.OTHER;
    const oc = oneWayCost[type] ?? round2(leaseDailyRate * oneWayDays);
    const be = leaseDailyRate > 0 ? Math.ceil(pc / leaseDailyRate) : null;
    return [
      { mode: 'PURCHASE', label: label('PURCHASE'), eligible: true, unit_cost: round2(pc), total_cost: round2(pc),
        notes: be ? `Owns the unit; cheaper than leasing after ${be} day(s)` : 'Owns the unit' },
      { mode: 'LEASE', label: label('LEASE'), eligible: true, unit_cost: round2(leaseDailyRate), total_cost: leaseTotal,
        notes: `USD ${leaseDailyRate}/day × ${Math.max(holdingDays, leaseMinDays)} day(s)${holdingDays < leaseMinDays ? ` (minimum lease ${leaseMinDays} days)` : ''}` },
      { mode: 'RENT', label: label('RENT'), eligible: true, unit_cost: round2(rentDailyRate), total_cost: rentTotal,
        notes: `USD ${rentDailyRate}/day × ${holdingDays} day(s), no long-term commitment` },
      { mode: 'ONE_WAY', label: label('ONE_WAY'), eligible: holdingDays <= oneWayDays, unit_cost: round2(oc), total_cost: round2(oc),
        notes: holdingDays <= oneWayDays
          ? `Flat one-way fee covers up to ${oneWayDays} day(s)`
          : `Not eligible: requirement is ${holdingDays} day(s), one-way lease covers up to ${oneWayDays} day(s)` },
    ];
  };

  // ---- sourcing decisions for every branch × type with open demand
  const recommendations = [];
  const decisionUnits = { USE_STOCK: 0, PURCHASE: 0, LEASE: 0, RENT: 0, ONE_WAY: 0 };
  for (const g of groupList) {
    if (g.demand <= 0) continue;
    if (g.shortfall <= 0) { decisionUnits.USE_STOCK += g.demand; continue; }
    const options = costOptions(g.container_type);
    const eligible = options.filter((o) => o.eligible).sort((a, b) => a.total_cost - b.total_cost || MODE_ORDER[a.mode] - MODE_ORDER[b.mode]);
    const best = eligible[0];
    const runnerUp = eligible[1];
    const pc = purchaseCost[g.container_type] ?? DEFAULT_PURCHASE_COST.OTHER;
    const breakeven = leaseDailyRate > 0 ? Math.ceil(pc / leaseDailyRate) : null;
    const parts = [
      `Shortfall ${g.shortfall} × ${g.container_type} at ${g.office_code}: ${best.label} is the cheapest option for a ${holdingDays}-day need at USD ${round2(best.total_cost * g.shortfall)}`,
      runnerUp ? `vs ${runnerUp.label} USD ${round2(runnerUp.total_cost * g.shortfall)}` : null,
      `available stock ${g.available} + ${g.expected_releases} expected release(s) cover ${Math.min(g.demand, g.supply)} of ${g.demand}`,
      breakeven ? `purchase breaks even against lease at ${breakeven} day(s)` : null,
      g.one_way_lane ? 'one-way lane (drop-off in another country)' : null,
    ].filter(Boolean);
    recommendations.push({
      office_id: g.office_id, office_code: g.office_code, office_name: g.office_name,
      country_code: g.country_code, country_name: g.country_name,
      region_code: g.region_code, region_name: g.region_name,
      continent_code: g.continent_code, continent_name: g.continent_name,
      container_type: g.container_type,
      demand: g.demand, available: g.available, expected_releases: g.expected_releases, supply: g.supply,
      shortfall: g.shortfall, one_way_lane: g.one_way_lane,
      recommended: best.mode, recommended_label: best.label,
      unit_cost: best.total_cost, total_cost: round2(best.total_cost * g.shortfall),
      rationale: `${parts.join('; ')}.`,
      options: options.map((o) => ({ ...o, for_shortfall: round2(o.total_cost * g.shortfall), recommended: o.mode === best.mode })),
    });
    decisionUnits[best.mode] += g.shortfall;
    // units already covered by stock at this branch/type
    decisionUnits.USE_STOCK += Math.min(g.demand, g.supply);
  }
  recommendations.sort((a, b) => b.shortfall - a.shortfall || b.demand - a.demand || a.office_code.localeCompare(b.office_code));

  // ---- rebalancing: move surplus stock between branches of the same container type
  const rebalance = [];
  const typesWithStock = [...new Set(groupList.filter((g) => g.surplus > 0 || g.shortfall > 0).map((g) => g.container_type))];
  for (const type of typesWithStock) {
    const surplusGroups = groupList.filter((g) => g.container_type === type && g.surplus > 0).map((g) => ({ ...g, left: g.surplus }));
    const shortGroups = groupList.filter((g) => g.container_type === type && g.shortfall > 0).map((g) => ({ ...g, left: g.shortfall }));
    for (const sg of surplusGroups) {
      for (const dg of shortGroups) {
        if (sg.left <= 0) break;
        if (dg.left <= 0 || sg.office_id === dg.office_id) continue;
        const units = Math.min(sg.left, dg.left);
        sg.left -= units; dg.left -= units;
        rebalance.push({
          container_type: type, units,
          from_office_id: sg.office_id, from_office_code: sg.office_code, from_country_code: sg.country_code,
          to_office_id: dg.office_id, to_office_code: dg.office_code, to_country_code: dg.country_code,
          note: `Move ${units} × ${type} from ${sg.office_code} surplus to ${dg.office_code} shortfall before sourcing`,
        });
      }
    }
  }

  // ---- summary + roll-ups
  const totals = emptyAgg();
  for (const g of groupList) {
    totals.required += g.required; totals.assigned += g.assigned; totals.demand += g.demand;
    totals.available += g.available; totals.expected_releases += g.expected_releases; totals.in_owner_stock += g.in_owner_stock;
  }
  const t = finishAgg(totals);
  const openJobs = jobs.filter((j) => j.open > 0);

  // ---- period projection (month buckets)
  const periodMap = new Map();
  for (const j of jobs) {
    const period = j.demand_date.slice(0, 7);
    if (!periodMap.has(period)) periodMap.set(period, { period, jobs: 0, open_jobs: 0, required: 0, assigned: 0, demand: 0 });
    const p = periodMap.get(period);
    p.jobs += 1; if (j.open > 0) p.open_jobs += 1;
    p.required += j.required; p.assigned += j.assigned; p.demand += j.open;
  }
  const by_period = [...periodMap.values()].sort((a, b) => a.period.localeCompare(b.period)).map((p) => {
    const supply = t.available + t.expected_releases;
    return { ...p, available: t.available, expected_releases: t.expected_releases, supply, surplus: Math.max(0, supply - p.demand), shortfall: Math.max(0, p.demand - supply) };
  });

  const by_branch = rollup(groupList, (g) => g.office_id || 0, (g) => ({
    office_id: g.office_id, office_code: g.office_code, office_name: g.office_name,
    country_code: g.country_code, country_name: g.country_name, region_code: g.region_code, region_name: g.region_name,
    continent_code: g.continent_code, continent_name: g.continent_name,
  }));
  const by_type = rollup(groupList, (g) => g.container_type, (g) => ({ container_type: g.container_type }));
  const by_country = rollup(groupList, (g) => g.country_code, (g) => ({
    country_code: g.country_code, country_name: g.country_name,
    region_code: g.region_code, region_name: g.region_name, continent_code: g.continent_code, continent_name: g.continent_name,
  }));
  const by_region = rollup(groupList, (g) => `${g.continent_code}:${g.region_code}`, (g) => ({
    region_code: g.region_code, region_name: g.region_name, continent_code: g.continent_code, continent_name: g.continent_name,
  }));
  const by_continent = rollup(groupList, (g) => g.continent_code, (g) => ({ continent_code: g.continent_code, continent_name: g.continent_name }));

  const purchaseBreakeven = {};
  for (const ty of allTypes) purchaseBreakeven[ty] = leaseDailyRate > 0 ? Math.ceil((purchaseCost[ty] ?? DEFAULT_PURCHASE_COST.OTHER) / leaseDailyRate) : null;

  return {
    generated_at: new Date().toISOString(),
    params: {
      from_date: fromDate, to_date: toDate, holding_days: holdingDays, lease_min_days: leaseMinDays,
      one_way_days: oneWayDays, rent_premium_pct: rentPremiumPct,
      purchase_cost: paramPurchase, lease_daily_rate: paramLease, rent_daily_rate: paramRent, one_way_cost: paramOneWay,
    },
    assumptions: {
      currency: 'USD', holding_days: holdingDays, lease_min_days: leaseMinDays, one_way_days: oneWayDays,
      rent_premium_pct: rentPremiumPct, lease_daily_rate: leaseDailyRate, lease_rate_source: leaseRateSource,
      rent_daily_rate: rentDailyRate, purchase_cost: purchaseCost, one_way_cost: oneWayCost,
      purchase_breakeven_days: purchaseBreakeven,
      note: 'Indicative USD costs: lease rate = lowest active owner lease rate (converted to USD); rent = lease rate + premium; purchase/one-way = acquisition history else default assumptions. Override via parameters.',
    },
    summary: {
      window: { from_date: fromDate, to_date: toDate },
      demand_jobs: jobs.length, open_jobs: openJobs.length,
      required: t.required, assigned: t.assigned, demand: t.demand,
      available_now: t.available, in_owner_stock: t.in_owner_stock, expected_releases: t.expected_releases,
      supply: t.supply, surplus: t.surplus, shortfall: t.shortfall, coverage_pct: t.coverage_pct,
      by_decision: decisionUnits,
      recommendation_count: recommendations.length,
      rebalance_opportunities: rebalance.length,
    },
    demand: jobs.sort((a, b) => a.demand_date.localeCompare(b.demand_date) || a.job_no.localeCompare(b.job_no)),
    by_period,
    by_branch, by_type, by_country, by_region, by_continent,
    recommendations, rebalance,
  };
}
