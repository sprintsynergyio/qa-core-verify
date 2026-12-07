# Untrusted To Trusted

The same test, before and after an assertion was added. Both folders are Playwright projects. Neither one calls a live site when you run `qa-core-verify` on it. The checker does not open a browser for this static audit.

`untrusted/tests/login.spec.ts` opens `/` and does not call `expect`. `trusted/tests/login.spec.ts` is that test plus `toHaveURL(/inventory/)`.

These files were copied from the commands below on 2026-12-07. `untrusted.stdout.txt` and `trusted.stdout.txt` are the stdout of those commands. The exit codes were 1 and 0. The PNG files are screenshots of `report.html` from the same runs (`--format html`). They are not drawings. The header version is the package version at the time of the run.

```sh
node dist/cli.js example-project/journey/untrusted --format console
node dist/cli.js example-project/journey/trusted --format console
```

Untrusted:

```text
Summary: 0 trusted, 0 review, 1 untrusted, 0 baseline-red, 0 not-run. 1 error, 0 warnings, 0 info findings.
```

Trusted:

```text
Summary: 1 trusted, 0 review, 0 untrusted, 0 baseline-red, 0 not-run. 0 errors, 0 warnings, 0 info findings.
```

The trusted run also prints `1 dynamic route call` because `toHaveURL(/inventory/)` is a regular expression, not a static path. The `page.goto('/')` route is tested in both runs, so coverage has no gap.

![Untrusted report](untrusted-report.png)

![Trusted report](trusted-report.png)
