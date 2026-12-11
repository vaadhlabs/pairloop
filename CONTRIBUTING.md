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
