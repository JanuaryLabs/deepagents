/** A `?raw` import: eve inlines the file's UTF-8 text when it builds the agent. */
declare module '*?raw' {
  const text: string;
  export default text;
}
