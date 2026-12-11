# Contributing

Build it:

```
npm ci
npm run build
```

Test it. While you work, run the spec files for what you changed:

```
npx vitest run --maxWorkers=2 tests/path/to/file.test.ts
```

Then run the whole suite once at the end with `npm test`. Each vitest worker can use about 4 GB of memory, so keep it to 2 workers and one suite at a time.

Keep changes small and add a test for what you change.

## Releasing

Publishing to npm runs in GitHub Actions (`.github/workflows/publish.yml`). To release:

1. Set the new version in `package.json` and `package-lock.json` (`npm version 0.2.0 --no-git-tag-version`), and commit.
2. Tag the commit with the same version and push the tag: `git tag v0.2.0 && git push origin v0.2.0`.

The workflow checks that the tag matches `package.json`, runs the tests, and publishes `@tensorcost/pairloop`. A version that's already on npm is skipped. You can also run it by hand from the Actions tab to publish the version in `package.json`.

It needs one repository secret, `NPM_TOKEN`: an npm access token that can publish to the `@tensorcost` scope. npm adds a provenance statement only when the repository is public.
