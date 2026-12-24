/** The URL that a `fetch` call asks for, whichever of its three forms `input` has. */
export function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return 'url' in input ? input.url : input.href;
}
