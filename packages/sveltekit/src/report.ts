/** Kit 3 says `kind`, Kit 2 `status`: only unexpected errors and 5xx are reported, never 4xx or redirects. */
export const reportable = (input: { kind?: string; status?: number }): boolean => (input.kind ? input.kind === 'unknown' : (input.status ?? 500) >= 500);

/** The part of SvelteKit's `handleError` input we read, in Kit 2 and Kit 3. */
export interface ErrorInput {
  error: unknown;
  kind?: string;
  status?: number;
}
