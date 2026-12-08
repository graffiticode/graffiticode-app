// Module hook for mounted tests: resolves @graffiticode/auth-react to the fake
// beside it, so a component tree reads a user the test controls, and "lodash"
// to an ESM shim (named imports from it work under webpack, not Node).
export async function resolve(specifier, context, next) {
  if (specifier === "@graffiticode/auth-react") {
    return { url: new URL("./auth-react.ts", import.meta.url).href, shortCircuit: true };
  }
  if (specifier === "lodash") {
    return { url: new URL("./lodash.mjs", import.meta.url).href, shortCircuit: true };
  }
  return next(specifier, context);
}
