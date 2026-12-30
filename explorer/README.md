# Devbox Explorer

A VS Code sidebar for devboxes. It lists every repository in `/workspace/<owner>/<repo>` with its unreviewed (unstaged),
reviewed (staged), unpushed and incoming changes, and shows the open one as a file tree or, with an `.slnx`, as a solution tree.

| Key | |
| --- | --- |
| `Ctrl+O` | Switch the repository. `Tab` changes the owner, `Ctrl+Enter` opens a new window. |
| `Ctrl+E` | Show the tree of the open repository |
| `Ctrl+I` | Show the current file in the tree |
| `Ctrl+R` | VS Code's *Open File...*, which used to be on `Ctrl+O` |

To install it, connect to the devbox and run **Extensions: Install from VSIX...**. The counts are as of the last fetch, because the
extension never fetches. The setting `devboxExplorer.root` replaces `/workspace`.
