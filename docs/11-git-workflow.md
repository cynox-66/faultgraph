# Git workflow

- Repo is public. Collaborators work on branches named `<name>/<topic>`, for example `satvik/brief-generator`.
- Open a pull request into `main`. Dev reviews and merges. Aadi may review when free.
- Commit early and often with clear messages. The submission needs a commit history from the event window, so many small honest commits beat one big one.
- Do not force-push. Do not rewrite history. Do not commit secrets, tokens, or personal data.
- Do not commit on behalf of someone else's identity. An AI tool commits as its user, and the commit message names the area, not the tool.
- AI use is disclosed in the README at submission, and so is every third-party library with its licence.
- Docs live in `docs/`. If you change a rule, a data shape or an owner, change the doc in the same pull request.
- Until `STATUS.md` says BUILD, pull requests may only touch docs, tasks and fixtures.
