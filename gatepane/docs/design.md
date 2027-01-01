# Design of Gatepane

Lets AI agents use company APIs without ever seeing the keys. To try it: `dev/run.sh`.

## Configuring services

Each entry in `gatepane.yaml` enables the package with that folder name in the image. For example:

```yaml
services:
  lexware:
    key_file: /run/secrets/lexware-api
```

Gatepane loads only the listed packages. Route their hosts to Gatepane on each devbox network.
Paths are absolute or relative to the YAML file. Restart Gatepane after changing the configuration or rotating a key.
A missing key file blocks requests for that service and shows a warning in Management. A missing package, conflicting
hosts, a missing `key_file` setting or an invalid key stops startup.

Management sets action permissions for every devbox. New services and actions start blocked. Removing a service
from the configuration or an action from its package drops its saved permissions on startup. Reintroducing it
requires granting access again. Omitting `services` or setting it to `{}` disables all services and clears their rules.

**Upgrading from `service_keys`:** deploy the new configuration and binary together. Back up `data_dir/services.json`
and list every service you want to keep under `services`, with the corresponding key file. Gatepane reads existing
permissions by package and action name, ignores legacy key names and omits them on the next save.
The development script seeds example permissions from `dev/services.json` for local testing.

## Decisions

- **Outside the agent's machine:** whatever an agent reads reaches the inference provider, so a key it can read counts as shared.
- **No settings for programs:** the services' names lead to Gatepane, which has a certificate authority of its own.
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
- **Rules need a deployment,** so that a person has read them. The website only sets the level.

## Open

- **No person has reviewed the code yet**, above all the login (`src/login.blood`, `src/passkey.blood`, `src/people.blood`), and [Blood](https://github.com/anomalyco/blood) is pre-alpha with unaudited TLS.
- The website shows what a security key signs, so whoever controls the browser can show something else.
- Requests show their raw JSON.
- Keys that sign requests, or have to be renewed (OAuth).
- Rules can't calculate, e.g. the total of an invoice.
- Rules per devbox.
