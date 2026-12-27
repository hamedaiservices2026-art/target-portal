/** "Chrome · Windows" from a browser's user agent; "—" when there is none. */
export function deviceOf(agent: string | null): string {
  if (!agent) return '—';
  const pick = (list: [RegExp, string][]) => list.find(([re]) => re.test(agent))?.[1];
  // Order matters: Edge and Samsung also say Chrome, Chrome also says Safari, Android also says Linux.
  const browser = pick([[/Edg/, 'Edge'], [/SamsungBrowser/, 'Samsung'], [/OPR\//, 'Opera'], [/Firefox|FxiOS/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari']]);
  const system = pick([[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Windows/, 'Windows'], [/Mac OS/, 'Mac'], [/Linux/, 'Linux']]);
  return [browser, system].filter(Boolean).join(' · ') || agent.slice(0, 40);
}
