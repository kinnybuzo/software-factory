/** Parse an HTTPS origin, rejecting credentials and non-origin URL components. */
export function parseHttpsOrigin(value: string | undefined): string | undefined {
  if (!value || !/^https:\/\/[^/?#@\s\\]+\/?$/i.test(value)) return undefined;
  return URL.parse(value)?.origin;
}
