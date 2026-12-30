---
name: gatepane
description: Use when you need a company service or API, a password, key or other secret, or when a response mentions Gatepane or approval_pending.
---

`https://gatepane.internal`:

```
GET  /services                 available services
GET  /services/{name}          what's allowed, what needs approval
GET  /secrets                  names and fields
GET  /secrets/{name}/{field}   raw value
GET  /requests                 this devbox's requests with their id, also from other sessions
POST /requests/{id}/note       plain text, tells the user what it's for
GET  /wait/{id}                returns once the user decided
```

- Services: call the official API URL, without a key.
- Secrets: never print them, use `$(curl -fsS ...)` inside the command.
- `403 approval_pending`: tell the user, then run `curl -sS .../wait/{id} && <same command>` in the background. It's sent only once.
