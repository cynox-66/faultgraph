#!/usr/bin/env python3
"""The import oracle for a Python answer key.

Asks Python's own import machinery, not faultgraph, which modules stop
resolving when a file moves. Nothing is installed and no virtualenv is needed:
resolution runs against the checkout with the repository root on the path,
which is how Python resolves a top-level package.

    python3 eval/oracles/py_import_resolve.py \
      --repo-root /checkouts/flask --move src/flask/helpers.py:src/flask/helpers2.py \
      --include src --out eval/logs/flask-import-helpers.json

Relative imports are resolved with importlib.util.resolve_name against the
module's own package, so `from .helpers import x` counts exactly as
`from flask.helpers import x` does. A module that cannot be resolved at all is
reported as unresolved rather than dropped, so a reader can see the resolver
was configured rather than broken.
"""
import argparse
import ast
import importlib.machinery
import importlib.util
import json
import os
import sys


def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument("--repo-root", required=True)
    p.add_argument("--move", required=True, help="old.py:new.py, repository-relative")
    p.add_argument("--include", action="append", default=[], help="subdirectory to scan; default the whole repo")
    p.add_argument("--out", required=True)
    return p.parse_args()


def module_name_for(rel_path):
    """The dotted module name a repository-relative file would have."""
    if rel_path.endswith(".py"):
        rel_path = rel_path[: -len(".py")]
    parts = [p for p in rel_path.split("/") if p]
    if parts and parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(parts)


def package_of(module_name):
    return module_name.rsplit(".", 1)[0] if "." in module_name else ""


def iter_python_files(root, include):
    bases = [os.path.join(root, inc) for inc in include] if include else [root]
    for base in bases:
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d not in {"node_modules", ".git", "dist", "build", "__pycache__", ".venv", "venv"}]
            for name in filenames:
                if name.endswith(".py"):
                    yield os.path.join(dirpath, name)


def resolve(spec, package, root):
    """Where Python would find `spec` imported from inside `package`."""
    if spec.startswith("."):
        try:
            target = importlib.util.resolve_name(spec, package) if package else None
        except (ImportError, ValueError):
            return None
        if target is None:
            return None
    else:
        target = spec
    finder = importlib.machinery.PathFinder()
    parts = target.split(".")
    # Search exactly where Python would: the path this run put the checkout on.
    path = [entry for entry in sys.path if entry]
    spec_obj = finder.find_spec(parts[0], path)
    if spec_obj is None:
        return None
    for depth in range(1, len(parts)):
        locations = spec_obj.submodule_search_locations
        if locations is None:
            return None
        # PathFinder needs the parent package already imported for a dotted
        # name, so resolve one component at a time against the parent's path.
        spec_obj = finder.find_spec(parts[depth], list(locations))
        if spec_obj is None:
            return None
    return spec_obj.origin


def main():
    args = parse_args()
    root = os.path.abspath(args.repo_root)
    old_rel, new_rel = args.move.split(":", 1)
    old_abs = os.path.abspath(os.path.join(root, old_rel))
    if not os.path.exists(old_abs):
        raise SystemExit(f"moved file does not exist in the checkout: {old_abs}")

    # A src/ layout puts the package one level down, so the scanned
    # directories go on the path as well as the root.
    for entry in [root] + [os.path.join(root, inc) for inc in args.include]:
        if entry not in sys.path:
            sys.path.insert(0, entry)

    importers = []
    unresolved = 0
    scanned = 0
    for path in iter_python_files(root, args.include):
        if os.path.abspath(path) == old_abs:
            continue
        scanned += 1
        rel = os.path.relpath(path, root).replace(os.sep, "/")
        module = module_name_for(rel)
        package = package_of(module)
        try:
            with open(path, "r", encoding="utf-8") as fh:
                tree = ast.parse(fh.read(), filename=rel)
        except (SyntaxError, UnicodeDecodeError):
            continue
        for node in ast.walk(tree):
            specs = []
            if isinstance(node, ast.Import):
                specs = [(alias.name, None) for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                base = "." * (node.level or 0) + (node.module or "")
                specs = [(base, alias.name) for alias in node.names]
            for spec, name in specs:
                if not spec:
                    continue
                candidates = [spec]
                # `from pkg import mod` can import a submodule of pkg.
                if name:
                    candidates.append(f"{spec}.{name}")
                for candidate in candidates:
                    origin = resolve(candidate, package, root)
                    if origin and os.path.abspath(origin) == old_abs:
                        importers.append(
                            {
                                "file": rel,
                                "line": node.lineno,
                                "specifier": candidate,
                                "form": "relative" if candidate.startswith(".") else "absolute",
                            }
                        )
                        break
                else:
                    if resolve(spec, package, root) is None:
                        unresolved += 1

    doc = {
        "oracle": "py-import-resolve",
        "repo_root": root,
        "python": sys.version.split()[0],
        "moved": {"from": old_rel, "to": new_rel},
        "include": args.include,
        "scanned_files": scanned,
        "ran_at": __import__("datetime").datetime.utcnow().replace(microsecond=0).isoformat() + "Z",
        "importers": sorted(importers, key=lambda i: (i["file"], i["line"])),
        "distinct_importers": len({i["file"] for i in importers}),
        "unresolved_specifiers": unresolved,
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, indent=2)
        fh.write("\n")
    print(
        f"scanned {scanned} file(s) with Python {doc['python']}: {doc['distinct_importers']} import {old_rel} "
        f"({len(importers)} specifier(s), {unresolved} unresolved)"
    )
    for imp in doc["importers"][:40]:
        print(f"  {imp['file']}:{imp['line']}  {imp['specifier']}")
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
