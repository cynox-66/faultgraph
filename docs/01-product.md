# Product: change planning workspace

## One sentence
Understand the system around a change before you hand it to an AI.

## What it does
1. **Import and validate** the supplied workbook once into a read-only snapshot. Bad data is reported, never guessed.
2. **Pick a change**: one of the 36 practice changes, or type any service plus a change type (this is how the jury's unseen changes are handled).
3. **Show the affected services** as a map and a list, each with a label (High, Degraded, Uncertain), its hop count and its path.
4. **Show the evidence** for one service: the edges on its path, their strength and evidence, and which edge limits the label.
5. **Show the rules in use** (the open assumptions) and let the user flip them to see what changes.
6. **Verify first** (optional): rank the Uncertain edges by how many services change if the edge is confirmed or does not exist. This comes from re-running the engine, not from a guess.
7. **Brief**: a short text for a coding agent, identical everywhere the view cannot be shown. See `docs/05-brief-format.md`.

"Live" means the engine recomputes on every change of input or rule, in the browser or MCP server. It does not mean monitoring a real system. The data is a fixed snapshot.

## What it is not
- Not an outage predictor. Rule R6: outputs are simulated risk exposure.
- Not a code analyser. The dataset has no files, code or tests. The brief replaces reading the dependency table, not opening code files.
- "No impact found" is never shown as "safe". The text is "no consumers found under the current rules".
- No claim about saving AI tokens. Nobody has measured it. For CH009 the brief is 2,924 bytes against 7,458 for the two CSV sheets, which proves nothing about tokens.

## Marks we are playing for (10 in the challenge book)
Correct affected components 3, direct and indirect reasoning 2, risk classification and uncertainty 2, unseen changes and cycles 2, useful mitigation and evidence 1. The rules engine decides the first four. Everything visual supports the last one and the demo.

## Why this and not something else
Deterministic rules decide every answer; AI only explains. The engine has to be correct first; the panel is a main target, not an afterthought, and is built from the same view as the browser page so one codebase serves both.
