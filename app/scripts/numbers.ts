/**
 * A count from a header: decimal digits only. `Number()` also read a sign,
 * an exponent, hex and binary, so `icy-metaint: 0x10` meant 16 and the title
 * was read from the wrong bytes. Same rule as bauhaus-android#209's strict
 * date parsing: what does not print back the same is refused. `null` when
 * absent or not a plain count; at most 15 digits, so it stays exact.
 */
export function parseCount(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || !/^[0-9]{1,15}$/.test(value)) {
    return null;
  }
  return Number(value);
}
