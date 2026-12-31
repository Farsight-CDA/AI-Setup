# Design of Voxpane

## Decisions

- One version for the whole repository, in `/version.json`. Betas like `0.17.3-beta.1` are pre-releases on GitHub, so that they come
  with the same signature and don't become the latest release.
- Voxpane only works with the devbox. Its image contains the plugin and gives it the version.
- App and plugin need the same minor version. Other combinations aren't supported.
- Each answer keeps its own state of the files, so older answers keep showing what they showed.
- Uploads are split into parts, and the client chooses the message ID. So a retry sends only what's missing, and never creates a
  second message.
- One long request reports all changes, so proxies have to allow a response to take a minute.

- Voxpane talks to Gatepane directly, not through the devbox. So the AI can't change what people see or sign. Which conversation
  asked is the only thing that comes from the devbox: it decides where a request is shown, not what is allowed.
- A conversation only shows its own requests. Everything else is one bar in the window used last. It looks like a
  minimized question and leads to the website.
- Nobody approves by voice. What OpenCode asks can only be allowed once, because "always" would change its rules for good.
- Voxpane only connects through Gatepane, with a security key, or with a QR code from its website. The same as a link is only for Linux.
- The login at Gatepane is sealed together with the token for OpenCode, so there is only one thing to unlock.
- On Android, only the device unlock protects a saved login. A YubiKey or passkey there would ask for the same as logging in again.
  Without it, there is no connection, so none exists only until the app ends.

## Open

- The server never deletes files, not even with their conversation.
- OpenCode refuses recordings above 20 MiB, just under eleven minutes. The apps don't say so beforehand.
- The login at Gatepane stays valid for up to 30 days after a connection was removed from the app. "Log out everywhere" ends it.
- On Linux, Voxpane can't use security keys yet, so people log in with a link and approve what needs one on the website.
- The token for OpenCode never expires, unlike the login at Gatepane. Only a new password of OpenCode ends it, on all devices.
- Focus, several displays and file dialogs are only tested by hand.
