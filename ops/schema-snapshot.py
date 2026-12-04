"""Check the SQL reference after migrating a disposable PostgreSQL 19 database."""
import argparse
import difflib
from pathlib import Path
import re
import subprocess
import sys

SNAPSHOT = Path(__file__).resolve().parents[1] / "db" / "schema.snapshot.sql"
SCHEMAS = ("catalog", "identity", "inventory", "ledger", "platform", "purchasing", "sales", "treasury")


def comparable(dump):
    # Only the outer pg_dump envelope is volatile. Preserve all DDL and function bodies.
    lines = dump.splitlines(keepends=True)
    for i, line in enumerate(lines[:16]):
        if re.fullmatch(r"-- Dumped (from database|by pg_dump) version 19(?:\.\d+)*[^\n]*\n", line):
            lines[i] = line.split("version ")[0] + "version 19\n"
        if re.fullmatch(r"\\restrict [A-Za-z0-9]+\n", line):
            key = line.split()[1]
            trailer = [j for j in range(max(0, len(lines) - 8), len(lines))
                       if lines[j].strip() == "\\unrestrict " + key]
            if len(trailer) != 1:
                raise ValueError("Incomplete pg_dump envelope")
            lines[i] = "\\restrict <key>\n"
            lines[trailer[0]] = "\\unrestrict <key>\n"
    return lines


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--write", action="store_true", help="refresh the reference from a clean migrated database")
    args = parser.parse_args()
    cmd = ["pg_dump", "--schema-only", "--no-owner", "--encoding=UTF8"]
    for schema in SCHEMAS:
        cmd.extend(["--schema", schema])
    # Connect via PGHOST/PGPORT/PGDATABASE/PGUSER, as in the migration CI job.
    dump = subprocess.check_output(cmd).decode("utf-8").replace("\r\n", "\n").rstrip("\n") + "\n"
    if not all(re.search(r"^-- Dumped " + origin + r" version 19\.", dump[:1500], re.M)
               for origin in ("from database", "by pg_dump")):
        sys.exit("Use PostgreSQL 19 for both the database and pg_dump")
    actual = comparable(dump)
    expected = comparable(SNAPSHOT.read_text(encoding="utf-8")) if SNAPSHOT.exists() else []
    if expected == actual:
        print("SQL schema snapshot matches")
        return
    if args.write:
        SNAPSHOT.write_text(dump, encoding="utf-8", newline="\n")
        return
    sys.stdout.reconfigure(encoding="utf-8")
    for line in difflib.unified_diff(expected, actual, fromfile="committed snapshot", tofile="migrated database"):
        sys.stdout.write(line)
    sys.exit("Schema changed. Review the migration and regenerate with --write.")


if __name__ == "__main__":
    main()
