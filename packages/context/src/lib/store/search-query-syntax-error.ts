/**
 * The search query of searchMessages is not valid FTS5 query syntax. The
 * cause is SQLite's error.
 */
export class SearchQuerySyntaxError extends Error {
  constructor(query: string, options: { cause: unknown }) {
    super(
      `The search query ${JSON.stringify(query)} is not valid FTS5 syntax. Put a term that has characters such as - or : in double quotes: "well-known" finds the term well-known.`,
      options,
    );
    this.name = 'SearchQuerySyntaxError';
  }
}
