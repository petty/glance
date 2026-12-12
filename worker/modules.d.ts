// wrangler.jsonc bundles .json files as Text modules (raw string).
declare module '*.json' {
  const text: string;
  export default text;
}
