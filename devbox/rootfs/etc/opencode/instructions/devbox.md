# Devbox

## Git usage

- Repositories live in `/workspace/<owner>/<repo>`
- Use the current checkout unless the user explicitly asks you to create a Git worktree.
- This devbox belongs to one person, the user. Plain `git` commits as them and credits you with a `Co-authored-by`
  trailer; don't set an identity or add that trailer yourself.
- `git push` uses your GitHub token, which can only push to your own forks. Where GitHub refuses it, git retries with
  the user's push key, which asks them for a YubiKey touch. Push to the user's repositories only when they ask you to.
- If a commit or push fails, report it and stop. Don't search for agent sockets or retry with another identity, key,
  `gh`, or a token.

## Scratch

`/scratch` is a 16 GB RAM disk for temporary work such as clones, benchmarks, tests, builds, and downloads.
- Create your own directory with `mktemp -d /scratch/XXXXXX` and delete it when the task is done.
- Keep anything that must survive in the repository.
- Use `/tmp` if you expect to need more space than is available in `/scratch`.
