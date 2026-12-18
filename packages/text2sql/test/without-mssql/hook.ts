import { registerHooks } from 'node:module';

// Loaded with `node --import` before each scenario: resolves `mssql` to a
// package that does not exist, as on a host that never installed it.
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    nextResolve(
      specifier === 'mssql' ? 'mssql-is-not-installed' : specifier,
      context,
    ),
});
