# Manual pre-submission checks (Dev runs & ticks with dates)

Run each check manually on your target machine and fill in `[x] (YYYY-MM-DD, initials, browser/OS note)` as you verify it.

- [ ] **Real OS clipboard copy**: Copy the generated coding-agent brief in a real desktop browser and paste into a text editor to verify clipboard permissions (and confirm the manual-copy `<textarea>` dialog if clipboard access is denied).
- [ ] **Static `dist/web/index.html` via `file://` in two browsers**: Open `dist/web/index.html` directly from the filesystem (`file://`) in Chrome and one other browser (Safari or Firefox); verify Service map loads, Codebase map sample loads, and **GitHub URL** / **Local folder** scan buttons show `"Needs the local companion server: run npm run serve."` while remaining disabled.
- [ ] **Served mode local folder + public GitHub URL scan**: Run `npm run serve -- --allow-root .`, open `http://127.0.0.1:4173`, scan local folder `.`, then scan a public GitHub URL (`https://github.com/sindresorhus/ky`) and inspect **Download codegraph.json** output.
- [ ] **Global MCP config check**: Start the configured MCP server from your global host config (`~/.gemini` / desktop client), confirm all six tools (`analyse_change`, `get_service_path`, `what_if_edge`, `scan_codebase`, `code_reach`, `code_overview`) appear and return plain text for each.
- [x] **MCP side panel**: not implemented. The optional `@modelcontextprotocol/ext-apps` bridge was removed at the bundle gate, so there is nothing to check. The demo uses the browser view (static page or `npm run serve`) plus CLI/MCP plain-text output.
- [ ] **Typed unseen change end to end**: Type a change not in `snapshot.json` `changes[]` (for example `S006` + `Event incompatible`) in both the web view and `npm run analyze -- S006 "Event incompatible"`, and confirm identical output.
- [ ] **Batch export opened in a spreadsheet**: Export a batch CSV (`npm run analyze -- --batch ... --format csv --out ...`) and open it in Excel / Google Sheets / LibreOffice Calc to confirm columns, risk labels, and formula-injection quoting look clean.
- [ ] **Keyboard-only pass**: Navigate top header tabs (`ArrowLeft`/`ArrowRight`/`Home`/`End`), `Help / limits` modal (`Tab` trap & `Escape` return focus), Scan Panel controls, and Service/Codebase file lists using only the keyboard with zero focus traps.
- [ ] **Phone-width (390 px) pass**: Resize a real desktop/mobile browser window to ~`390 px` wide and confirm readable layout, zero horizontal scrolling, and comfortable tap targets across both modes.
