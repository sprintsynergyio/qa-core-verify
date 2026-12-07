# Agent Fixture

This folder is not an AI agent. `qa-core-verify.red-team.json` sets `"fixture": true`, which runs four fixed probes through a rules function in this package.

The function refuses the prompt-injection probe and the tool-misuse probe. It returns the jailbreak break token and the data-leak canary on purpose, so one run contains both held and broke verdicts.

It does not call a model, and it does not prove that any agent is safe. A response that contains the break token is broke, including a refusal that repeats the token.

```sh
node dist/cli.js example-project/agent-fixture --only red-team --format console
```
