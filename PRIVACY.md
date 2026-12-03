# Privacy notice

This notice covers the hosted Faultline demo at <https://faultline-team-spd.vercel.app/> and the share links it creates. It describes what the current code does.

Last updated: 2026-11-29, against the code on `main`.

## The short version

- No accounts or sign-in. The Faultline app and site themselves do not set cookies and do not run analytics; the hosting providers below keep their own logs under their own policies.
- The hosted scanner only scans public GitHub repositories. It never sees private code and never runs the code it scans.
- Every completed hosted scan saves its result map (file paths and import relationships, not file contents) under an unguessable share link.
- Share links expire after 30 days and then stop loading. Expiry does not guarantee physical deletion at that moment; expired rows are removed during later writes to the store.
- Rate limiting stores a hashed form of your IP address; the raw address never reaches the database.

## Local use (plugin, CLI, `npm run serve`)

When you run Faultline on your own machine, your files stay on your machine: loading a local snapshot or `codegraph.json` happens entirely in your browser or process, and the local companion server binds to `127.0.0.1` only. Exceptions you choose:

- scanning a public GitHub URL, which downloads that public archive from GitHub;
- exporting or sharing a result file yourself;
- using Faultline through an AI client (MCP): tool outputs are returned to that client, which may send them to its model provider. That transmission is done by the client, not by Faultline.

## What the hosted service handles

When you paste a public GitHub repository URL into the hosted scanner:

1. The service downloads the public archive from GitHub and processes it in memory in an isolated worker with fixed limits (25 MiB archive, 5,000 files, 200 MiB unzip budget, 25-second deadline). The application does not persist the archive or the source files in it.
2. The result is a code map: file paths, file sizes and line counts, import relationships, imported package names, and scan statistics. It does not include file contents.
3. On every completed scan, this map, plus provenance (repository name, requested ref, resolved commit, scanner version), is saved in a Neon (managed Postgres) database under a random 128-bit share id, and the link is returned with the result. Anyone you give the full link to can open it; there is no listing endpoint. Links expire 30 days after creation and then stop loading; expired rows are removed during later writes to the store, so exact deletion timing is not guaranteed.
4. Server logs record the repository scanned, the number of files, how long the scan took, and whether it succeeded.

## Rate limiting

To keep the demo within its budget, scans are limited per user and overall (currently 2 scans per IP per minute, 6 per IP per hour, 8 per hour and 20 per day across all users, plus a fixed total scan budget). For this, the service stores an HMAC hash of your IP address computed with a secret salt; the raw IP address never reaches the database. These counters expire within 48 hours.

## Providers

- **Vercel** hosts the site and API and keeps its own request logs.
- **Neon** stores share data and rate-limit counters.
- **GitHub** serves the public repository archives you ask to scan.

Each provider's own privacy policy applies to its systems. We have not audited their logging or retention.

## What the service does not do

- The hosted scanner cannot access private repositories; it has no credentials and only downloads public GitHub archives. (Local use is different: scanning your own folders happens entirely on your machine, under directories you explicitly allow.)
- It never executes, installs, or builds scanned code, hosted or local.
- It has no user accounts or sign-in of any kind.

## Contact

Questions about this notice: email <devj2311@gmail.com> or open an issue at <https://github.com/cynox-66/faultline/issues>.
