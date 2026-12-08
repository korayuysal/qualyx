# Releasing to npm

Two packages are public: `qualyx` (the CLI, `packages/cli`) and `@qualyx/core` (the engine it imports,
`packages/core`). They share one version number. `@qualyx/worker` and `web` are private and never published.

Publishing is done by hand by the npm owner. Agents and CI never run `npm publish`.

Once only: the `@qualyx` scope must belong to you. Create the free npm organization `qualyx`
(npmjs.com -> Add Organization) under the account that owns `qualyx`.

## Steps

1. Start from an up-to-date `main` with a clean tree: `git switch main && git pull && npm ci`.
2. Bump both packages to the same version, and point the CLI at it:
   ```bash
   V=0.4.0
   npm version $V --no-git-tag-version -w packages/core -w packages/cli
   npm pkg set "dependencies.@qualyx/core=^$V" -w packages/cli
   npm install   # updates package-lock.json
   ```
3. Add a `## [$V] - YYYY-MM-DD` section to `CHANGELOG.md` (Added / Changed / Fixed).
4. Build and test: `npm run build -w packages/core && npm run typecheck && npx vitest run`.
   `packages/cli/src/__tests__/release/pack.test.ts` checks what each tarball holds and that no dependency is
   workspace-only.
5. Look at the tarballs: `npm pack --dry-run -w packages/core -w packages/cli`. Optional smoke test:
   ```bash
   npm pack -w packages/core -w packages/cli --pack-destination /tmp/qx
   cd "$(mktemp -d)" && npm init -y >/dev/null
   npm install /tmp/qx/qualyx-core-$V.tgz /tmp/qx/qualyx-$V.tgz && npx qualyx --version
   ```
6. Commit and tag: `git commit -am "chore(release): $V" && git tag v$V`.
7. Publish core first (the CLI depends on it), then the CLI:
   ```bash
   npm publish -w packages/core --access public
   npm publish -w packages/cli --access public
   ```
   `prepack` rebuilds each package, so the tarball never holds a stale `dist/`.
8. Push: `git push origin main v$V`. Check: `npm view qualyx@$V dependencies` and `npx qualyx@$V --version`.

If the CLI publish fails after core went out, fix and publish the CLI with the same version; core stays as is.
A broken release is fixed with a new patch version (`npm deprecate qualyx@<bad> "use <good>"`), never by unpublishing.
