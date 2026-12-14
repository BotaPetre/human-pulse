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

/**
 * Like readPositiveInteger, for settings where 0 is meaningful (e.g. "trust no proxy").
 */
export function readNonNegativeInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const rawValue = env[name];
  if (rawValue === undefined || rawValue === '') {
    return fallback;
  }

  const parsedValue = Number(rawValue);
  const isNonNegativeInteger = Number.isInteger(parsedValue) && parsedValue >= 0;
  if (!isNonNegativeInteger) {
    throw new Error(`${name} must be 0 or a positive integer, got "${rawValue}"`);
  }

  return parsedValue;
}

/**
 * A mistyped URL would otherwise only show up on the first real request; checking it at startup
 * fails right away, with the setting's name in the error.
 */
export function readUrl(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const rawValue = env[name];
  if (rawValue === undefined || rawValue === '') {
    return fallback;
  }

  if (!URL.canParse(rawValue)) {
    throw new Error(`${name} must be a URL, got "${rawValue}"`);
  }

  return rawValue;
}
