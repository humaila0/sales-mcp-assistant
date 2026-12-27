/**
 * Vite (and therefore Vitest) turns `import source from "./file.ts?raw"`
 * into that file's text. test/readonly.test.ts uses it to scan the SQL layer
 * without needing filesystem access inside the Workers runtime.
 */
declare module "*?raw" {
  const content: string;
  export default content;
}
