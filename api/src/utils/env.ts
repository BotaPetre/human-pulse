/**
 * Env vars are always strings; this turns one into a number once, at startup, and fails loudly
 * on typos like "8o87" rather than letting them reach the server.
 */
export function readPositiveInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const rawValue = env[name];
  if (rawValue === undefined || rawValue === '') {
    return fallback;
  }

  const parsedValue = Number(rawValue);
  const isPositiveInteger = Number.isInteger(parsedValue) && parsedValue > 0;
  if (!isPositiveInteger) {
    throw new Error(`${name} must be a positive integer, got "${rawValue}"`);
  }

  return parsedValue;
}
