# Design of Voxpane

## Decisions

- App and plugin need the same minor version. Other combinations aren't supported.
- Each answer keeps its own state of the files, so older answers keep showing what they showed.
- Uploads are split into parts, and the client chooses the message ID. So a retry sends only what's missing, and never creates a
  second message.
- One long request reports all changes, so proxies have to allow a response to take a minute.

## Open

- How all parts are versioned and released together. Until then, the download links lead nowhere. The former workflow is in the
  first commit.
- The server never deletes files, not even with their conversation.
- OpenCode refuses recordings above 20 MiB, just under eleven minutes. The apps don't say so beforehand.
- Focus, several displays and file dialogs are only tested by hand.
