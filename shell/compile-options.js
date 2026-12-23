/** How the shell's TypeScript becomes JavaScript: the page (index.html's loader) and the build (dev/compile.mjs) alike. */
export const compileOptions = (url) => ({
  transforms: ["typescript", "jsx"],
  jsxRuntime: "automatic",
  jsxImportSource: "preact",
  production: true,
  filePath: url,
});
