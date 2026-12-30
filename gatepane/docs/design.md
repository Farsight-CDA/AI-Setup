# Design of Gatepane

Lets AI agents use company APIs without ever seeing the keys. To try it: `dev/run.sh`.

## Decisions

- **Outside the agent's machine:** whatever an agent reads reaches the inference provider, so a key it can read counts as shared.
- **No settings for programs:** the services' names lead to Gatepane, which has a certificate authority of its own.
- **Networks instead of tokens:** whoever reaches the agents' port may use everything that's allowed. The website is in another
  network, and ports are bound to interfaces, because an agent with root could get around addresses.
- **Fail instead of wait:** a request that needs approval fails at once, because most programs give up after a minute. Later the
  agent runs the same program again.
- **Sent at most once per approval,** exactly as shown. If the connection breaks, the outcome is unknown and nothing is repeated.
- **No database:** a restart forgets waiting requests.
- **Everything is denied by default.** If several actions match, all have to accept the request and the strictest choice counts, so
  each file can be reviewed on its own.
- **Rules need a deployment,** so that a person has read them. The website only sets allow, approval or deny.

## Open

- **No person has reviewed the code yet**, and [Blood](https://github.com/anomalyco/blood) is pre-alpha with unaudited TLS.
- A second factor for each approval. Until then, a stolen login session can approve.
- Voxpane should show waiting requests. To approve there, it needs a login that the agent can't reach.
- Keys that sign requests, or have to be renewed (OAuth).
- Rules can't calculate, e.g. the total of an invoice.
- Rights per person.
