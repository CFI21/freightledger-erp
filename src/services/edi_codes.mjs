// UN/EDIFACT code lists used by the carrier EDI importer (container movement CODECO messages):
//   - 8053 equipment type code (container size/type, e.g. 42P0 = 40' HC, 22G1 = 20' GP)
//   - 8249 container movement status code (1..9): cleared / released / returned / refused ...
// Only the codes that mean something to FreightLedger are translated; any other code is passed through as text.
export const CONTAINER_TYPE_CODES = {
  '20GP': '20GP', '22G1': '20GP', '2210': '20GP', '22G0': '20GP', '22P1': '20GP', '22P3': '20GP', '2200': '20GP',
  '40GP': '40GP', '42G1': '40GP', '4210': '40GP', '42G0': '40GP', '42P1': '40GP', '42P3': '40GP', '4200': '40GP',
  '40HC': '40HC', '42P0': '40HC', '42P7': '40HC', '45G1': '40HC', '4410': '40HC', 'L5G1': '40HC', '45P3': '40HC',
  '45HC': '45HC', '45P0': '45HC', '45P1': '45HC', 'L5P1': '45HC',
  '20RF': '20RF', '22R1': '20RF', '22R0': '20RF', '22R3': '20RF',
  '40RF': '40RF', '42R0': '40RF', '42R1': '40RF', '45R1': '40RF', 'L5R1': '40RF',
  'LCL': 'LCL',
};
export const MOVEMENT_STATUS_CODES = {
  '1': { code: 'REFUSED', text: 'Container not available' },
  '2': { code: 'REFUSED', text: 'Export clearance refused' },
  '3': { code: 'REFUSED', text: 'Import clearance refused' },
  '4': { code: 'REFUSED', text: 'Import clearance refusal' },
  '5': { code: 'RELEASE', text: 'Import cleared' },
  '6': { code: 'RELEASE', text: 'Empty release given' },
  '7': { code: 'REFUSED', text: 'Empty return refused' },
  '8': { code: 'RETURN', text: 'Empty returned' },
  '9': { code: 'RELEASE', text: 'Full release given' },
};

/** Translate an 8053 equipment type code (or an already readable type) to a FreightLedger container type. */
export function packageIdentifier(code) {
  const k = String(code || '').trim().toUpperCase();
  if (!k) return '';
  return CONTAINER_TYPE_CODES[k] || k;
}

/** Translate an 8249 container movement status code (or readable text) to { code, text }. */
export function containerStatus(status) {
  const s = String(status ?? '').trim().toUpperCase();
  if (!s) return { code: '', text: '' };
  if (MOVEMENT_STATUS_CODES[s]) return MOVEMENT_STATUS_CODES[s];
  if (/GATE_?IN|ARRIVAL|DISCHARG|CLEAR/.test(s)) return { code: 'RELEASE', text: status };
  if (/RETURN/.test(s)) return { code: 'RETURN', text: status };
  if (/HOLD|REFUS|UNAVAIL/.test(s)) return { code: 'REFUSED', text: status };
  if (/RELEAS|DELIVER|PICK/.test(s)) return { code: 'RELEASE', text: status };
  return { code: '', text: status };
}
