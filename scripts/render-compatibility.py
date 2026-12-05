"""
Renders docs/compat-matrix.json (written by test/integration/compat-probe.ts)
into docs/compatibility.md. The table is never hand-edited: re-run the probe and
re-render so the document cannot drift away from what the servers actually do.
"""
import io
import json
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MATRIX = os.path.join(ROOT, "docs", "compat-matrix.json")
OUT = os.path.join(ROOT, "docs", "compatibility.md")
README = os.path.join(ROOT, "README.md")
START = "<!-- compat-matrix:start -->"
END = "<!-- compat-matrix:end -->"


def cell(c):
    if c["outcome"] == "ok":
        return "yes"
    if c["outcome"] == "unsupported":
        return "no"
    return "**?**"


def detail(c):
    text = c.get("detail") or ""
    if c["outcome"] == "ok":
        return ""
    if "no such column type" in text:
        return "no such column type on this engine"
    if text.startswith("PGRST100"):
        return "refused by the operator guard"
    if text.startswith("PGRST202"):
        return "no such routine in the fixture"
    if text.startswith("PGRST204"):
        return "no such column on this engine"
    if text.startswith("PGRST205"):
        return "no such table"
    if c["status"] == 500:
        return "statement emitted, engine rejects it"
    return text[:60]


def table(data, engines, features):
    """The feature matrix, without the grouping rows the full document uses."""
    lines = []
    lines.append("| | " + " | ".join(engines) + " |")
    lines.append("| --- | " + " | ".join(":---:" for _ in engines) + " |")
    last = None
    for f in features:
        if f["group"] != last:
            last = f["group"]
            lines.append("| **" + last + "** | " + " | ".join("" for _ in engines) + " |")
        row = data["cells"][f["group"] + "\u0000" + f["feature"]]
        lines.append("| " + f["feature"] + " | " + " | ".join(cell(row[e]) for e in engines) + " |")
    return lines


def write_readme(data):
    """
    Splices the matrix into README.md between its markers. The block is
    generated so the summary a reader sees first cannot drift from the probe.
    """
    if not os.path.exists(README):
        return
    text = io.open(README, encoding="utf-8").read()
    start = text.find(START)
    end = text.find(END)
    if start < 0 or end < 0 or end < start:
        print("README.md has no compat-matrix markers; skipping")
        return

    body = [
        "",
        "Measured on " + data["generatedAt"][:10] + "; `yes` means a real request returned a successful response.",
        "The reasons behind every `no`, and how to regenerate this table, are in",
        "[docs/compatibility.md](docs/compatibility.md).",
        "",
    ]
    body.extend(table(data, data["engines"], data["features"]))
    body.append("")
    block = START + "\n" + "\n".join(body) + "\n" + END
    io.open(README, "w", encoding="utf-8", newline="\n").write(text[:start] + block + text[end + len(END):])
    print("wrote", README)


def main():
    data = json.load(io.open(MATRIX, encoding="utf-8"))
    engines = data["engines"]
    features = data["features"]

    out = []
    out.append("# Database compatibility")
    out.append("")
    out.append(
        "What anygrest can do on each supported engine. **Generated** from live servers by "
        "`test/integration/compat-probe.ts` on "
        + data["generatedAt"][:10]
        + "; do not hand-edit."
    )
    out.append("")
    out.append("`yes` means a real request against that engine returned a successful response.")
    out.append(
        "`no` means the feature could not be served, and the reasons table says why. A `no` is a "
        "property of the engine or of its type system, not of a missing code path, except where "
        "the reason says otherwise."
    )
    out.append("")
    out.append("| | " + " | ".join(engines) + " |")
    out.append("| --- | " + " | ".join(":---:" for _ in engines) + " |")

    last = None
    for f in features:
        if f["group"] != last:
            last = f["group"]
            out.append("| **" + last + "** | " + " | ".join("" for _ in engines) + " |")
        row = data["cells"][f["group"] + "\u0000" + f["feature"]]
        out.append("| " + f["feature"] + " | " + " | ".join(cell(row[e]) for e in engines) + " |")
    out.append("")

    out.append("## Why a cell says no")
    out.append("")
    out.append("| feature | " + " | ".join(engines) + " |")
    out.append("| --- | " + " | ".join(":---" for _ in engines) + " |")
    for f in features:
        row = data["cells"][f["group"] + "\u0000" + f["feature"]]
        if all(cell(row[e]) == "yes" for e in engines):
            continue
        out.append(
            "| "
            + f["feature"]
            + " | "
            + " | ".join(detail(row[e]) if cell(row[e]) == "no" else "" for e in engines)
            + " |"
        )
    out.append("")

    out.append("## Notes")
    out.append("")
    for f in features:
        if f.get("note"):
            out.append("- **" + f["feature"] + "** — " + f["note"])
    out.append("- Every engine shares the same fixture tables; the JSON / array / range columns are")
    out.append("  created per engine in that engine's own spelling, so a `no` there reflects the type")
    out.append("  system rather than the fixture.")
    out.append("- SQLite is covered by the unit suite rather than this probe, because it needs no")
    out.append("  server; see `README.md` for its per-feature behaviour.")
    out.append("")

    io.open(OUT, "w", encoding="utf-8", newline="\n").write("\n".join(out) + "\n")
    print("wrote", OUT)
    write_readme(data)


main()
