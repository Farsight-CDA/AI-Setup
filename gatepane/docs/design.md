# Design of Gatepane

Lets AI agents use company APIs without ever seeing the keys. To try it: `dev/run.sh`.

## Decisions

- **Outside the agent's machine:** whatever an agent reads reaches the inference provider, so a key it can read counts as shared.
- **No settings for programs:** the services' names lead to Gatepane, which has a certificate authority of its own.
- **TLS 1.3:** Blood's statically linked AWS-LC backend handles both sides of the proxy and verifies WebAuthn signatures.
  Gatepane prepares the certificates once at startup and selects them by server name.
- **Bitwarden and Vaultwarden:** Gatepane accepts PBKDF2 (5,000–5,000,000 iterations) and Argon2id (16–128 MiB,
  2–10 iterations, 1–16 lanes). It checks the server's parameters before allocating memory for a login.
- **Networks instead of tokens:** each devbox reaches Gatepane through a network of its own, and that's how Gatepane knows who asks.
  Whoever reaches that port may use everything that's allowed. The website is in another network, and ports are bound to
  interfaces, because an agent with root could get around addresses.
- **One person per devbox:** they see and approve only what their own AI asks for. Rules count for all devboxes.
- **The management is an account of its own.** It sets rules and invites people, but approves nothing.
- **Security keys instead of passwords:** a link registers one, and then it logs in, with its PIN. There's no other login, so
  Gatepane depends on no other service. `gatepane link CONFIG` prints a link for the management, for the start and for emergencies.
- **Four levels** for each action and secret: `allow`, `approval` (a click), `yubikey` (a touch, too) and `deny`. A security key signs
  exactly the method, address and body of one approval, so a stolen login or a changed website can't approve something else
  later.
- **After the login, only approvals ask for the security key.** It's usually plugged in, so asking again for rules, keys or links
  would only stop somebody who controls the browser or stole a login. The management's login only lasts 12 hours.
- **Apps can log in without a security key:** whoever is logged in gets a code that works once within five minutes, as a QR code or a
  link. The app gets a login of its own, so nothing secret is in the QR code for long.
- **One login for the devbox, too:** whoever is logged in gets a code from OpenCode that works once, and their app uses it directly at
  the devbox. A helper in the devbox waits for that, so Gatepane needs neither OpenCode's password nor a way into the devbox.
- **Requests belong to a conversation:** the helper finds the process that sent a request and the conversation that started it, so
  that Voxpane shows it there. This is only for display. An agent could fake it, and requests from containers have none.
- **Secrets** count for an hour or a day, and only in the devbox that asked. Only the management can allow them for good.
- **Changed rules cancel waiting requests:** all of that service or secret, whatever changed. The AI asks again under the new rules.
  That's rare, and much simpler than working out what still applies. Blocking a secret also ends access that was approved.
- **Fail instead of wait:** a request that needs approval fails at once, because most programs give up after a minute. Later the
  agent runs the same program again.
- **Sent at most once per approval,** exactly as shown. If the connection breaks, the outcome is unknown and nothing is repeated.
  For an hour, running the program again gives the same result. Only if the action changed to `allow` in the meantime, a body that
  Gatepane passes on without reading it is sent again.
- **No database:** a restart forgets waiting requests.
- **Service actions are denied by default.** If several actions match, all have to accept the request and the strictest choice
  counts, so each file can be reviewed on its own. New secrets require a security key by default.
- **Rule packages need review before deployment.** The deployment binds each package to its service key.
  Management only sets permission levels, so it can't redirect a key to another service.
  Gatepane compiles schema patterns at startup with a limit of 4,096 regex operations per pattern.

## Open

- **No person has reviewed the code yet**, above all the login (`src/login.blood`, `src/passkey.blood`, `src/people.blood`).
  [Blood](https://github.com/anomalyco/blood/releases/tag/v0.0.30) is pre-alpha and warns against production use of its
  unaudited TLS and crypto bindings. `src/unseal.blood` still implements AES-CBC and RSA-OAEP decryption for vault entries.
- The website shows what a security key signs, so whoever controls the browser can show something else.
- Requests show their raw JSON.
- Keys that sign requests, or have to be renewed (OAuth).
- Rules can't calculate, e.g. the total of an invoice.
- Rules per devbox.
