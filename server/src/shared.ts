/**
 * The server's single import of the shared package.
 *
 * Everything in `server/src` imports shared types and rules from here rather than from
 * `@ferry/shared` directly, and this one file reaches across with a relative path.
 *
 * The reason is Vercel's build. It transpiles each `.ts` file to `.js` in place and
 * traces the import graph to decide what to include, but it does not rewrite a
 * workspace package's `exports` map - so a bare `@ferry/shared` specifier ends up in
 * the output pointing at a `src/index.ts` that the build has already turned into
 * `src/index.js`. A relative specifier has no such indirection: the tracer follows it,
 * the emitted import matches the emitted file, and the function loads.
 *
 * The alternative was to give `packages/shared` a real build step and publish `dist/`.
 * That would mean the deployed server runs compiled output while the tests run source,
 * which is the one property the "consumed as source" decision exists to protect.
 *
 * `agent/` still imports `@ferry/shared` by name: it is run directly by Bun and is
 * never bundled, so none of the above applies to it.
 */
export * from "../../packages/shared/src/index.js";
