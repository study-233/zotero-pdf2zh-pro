"""Long-lived reading memory, independent of disposable task checkpoints."""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import unicodedata
from contextlib import closing
from pathlib import Path


def normalize_text(text: str) -> str:
    text = unicodedata.normalize("NFKC", text).replace("\u00ad", "")
    return " ".join(text.split())


def document_fingerprint(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


class TranslationMemory:
    def __init__(self, path: Path, *, timeout=30):
        self.path = Path(path)
        self.timeout = timeout
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self.connect()) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS documents (
                    id INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE,
                    source_filename TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                    updated_at TEXT DEFAULT CURRENT_TIMESTAMP
                );
                CREATE TABLE IF NOT EXISTS paragraphs (
                    id INTEGER PRIMARY KEY, document_id INTEGER NOT NULL REFERENCES documents(id),
                    target_lang TEXT NOT NULL, page INTEGER NOT NULL, paragraph_id TEXT NOT NULL,
                    source TEXT NOT NULL, translation TEXT NOT NULL,
                    normalized_source TEXT NOT NULL, normalized_translation TEXT NOT NULL,
                    source_hash TEXT NOT NULL, formatting_incomplete INTEGER NOT NULL DEFAULT 0,
                    UNIQUE(document_id, target_lang, page, paragraph_id, source_hash)
                );
                CREATE INDEX IF NOT EXISTS idx_memory_page ON paragraphs(document_id, target_lang, page);
                CREATE INDEX IF NOT EXISTS idx_memory_source ON paragraphs(document_id, source_hash);
                CREATE TABLE IF NOT EXISTS recovery_sync (
                    source_key TEXT PRIMARY KEY, source_signature TEXT NOT NULL,
                    checkpoint_signature TEXT NOT NULL, fingerprint TEXT NOT NULL
                );
            """)
            if "formatting_incomplete" not in {row[1] for row in db.execute("PRAGMA table_info(paragraphs)")}:
                db.execute("ALTER TABLE paragraphs ADD COLUMN formatting_incomplete INTEGER NOT NULL DEFAULT 0")

    def connect(self):
        db = sqlite3.connect(self.path, timeout=self.timeout)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        return db

    def upsert(self, fingerprint, entries, *, target_lang="zh-CN", filename="", sync_marker=None):
        rows = []
        language = target_lang.lower().replace("_", "-")
        for entry in entries:
            source = entry.get("source") or ""
            translation = entry.get("readingTranslation", entry.get("translation")) or ""
            if (entry.get("status") != "succeeded" or not source.strip() or not translation.strip()
                    or entry.get("quality", {}).get("status") == "failed"):
                continue
            # Legacy checkpoints may lack the composition map. Keep their prose
            # reusable (zero provider calls), but label unavailable layout text.
            incomplete = False
            if "readingTranslation" not in entry:
                translation = re.sub(r"</?style(?:\s[^>]*)?>", "", translation)
                translation, replacements = re.subn(r"\{/?[vti]\d+\}|<[/]?[vti]\d+>", "⟦原排版内容⟧", translation)
                incomplete = replacements > 0
            normalized = normalize_text(source)
            normalized_translation = normalize_text(translation)
            if not normalized or not normalized_translation:
                continue
            rows.append((language, entry["page"], str(entry.get("paragraphId") or ""),
                         source, translation, normalized, normalized_translation,
                         hashlib.sha256(normalized.encode()).hexdigest(), int(incomplete)))
        with closing(self.connect()) as db, db:
            db.execute("INSERT INTO documents(fingerprint, source_filename) VALUES (?, ?) "
                       "ON CONFLICT(fingerprint) DO UPDATE SET updated_at=CURRENT_TIMESTAMP",
                       (fingerprint, filename))
            document_id = db.execute("SELECT id FROM documents WHERE fingerprint=?", (fingerprint,)).fetchone()[0]
            db.executemany("""INSERT INTO paragraphs(document_id, target_lang, page, paragraph_id,
                source, translation, normalized_source, normalized_translation, source_hash, formatting_incomplete)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(document_id, target_lang, page, paragraph_id, source_hash) DO UPDATE SET
                translation=excluded.translation, normalized_translation=excluded.normalized_translation,
                formatting_incomplete=excluded.formatting_incomplete
            """, ((document_id, *row) for row in rows))
            if sync_marker is not None:
                db.execute("INSERT OR REPLACE INTO recovery_sync VALUES (?, ?, ?, ?)",
                           (*sync_marker, fingerprint))
        return len(rows)

    def lookup(self, fingerprint, text, *, page=None, side="source", target_lang=None, exact_only=False):
        selected = normalize_text(text)
        if not selected:
            return {"status": "ok", "matched": False}
        column = "normalized_translation" if side == "translation" else "normalized_source"
        where = "document_id=(SELECT id FROM documents WHERE fingerprint=?)"
        args = [fingerprint]
        if target_lang:
            where += " AND target_lang=?"
            args.append(target_lang.lower().replace("_", "-"))
        with closing(self.connect()) as db:
            exact = f"{column}=?"
            exact_args = [selected]
            if side == "source":
                exact += " AND source_hash=?"
                exact_args.append(hashlib.sha256(selected.encode()).hexdigest())
            row = db.execute(f"SELECT * FROM paragraphs WHERE {where} AND {exact} "
                             "ORDER BY (page=?) DESC, id DESC LIMIT 1",
                             (*args, *exact_args, page)).fetchone()
            if row is None and exact_only:
                return {"status": "ok", "matched": False}
            # Page-local containment first. instr treats %, _ and quotes literally.
            if row is None and page is not None:
                row = db.execute(f"SELECT * FROM paragraphs WHERE {where} AND page=? AND instr({column}, ?) > 0 "
                                 f"ORDER BY length({column}), id DESC LIMIT 1", (*args, page, selected)).fetchone()
            if row is None:
                row = db.execute(f"SELECT * FROM paragraphs WHERE {where} AND instr({column}, ?) > 0 "
                                 f"ORDER BY length({column}), id DESC LIMIT 1", (*args, selected)).fetchone()
        if row is None:
            return {"status": "ok", "matched": False}
        return {"status": "ok", "matched": True, "matchType": "exact" if row[column] == selected else "contained",
                "selected": text, "source": row["source"], "translation": row["translation"],
                "page": row["page"], "paragraphId": row["paragraph_id"], "targetLang": row["target_lang"],
                "fromTranslationMemory": True, "formattingIncomplete": bool(row["formatting_incomplete"])}


def _file_signature(path):
    try:
        stat = path.stat()
    except FileNotFoundError:
        return None
    return [stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns]


def sync_recovery(memory_path, payload, *, timeout=30):
    """Read only the checkpoint; never alter its fingerprint, retries or lifetime."""
    if not payload.get("input_path"):
        return 0
    input_path = Path(payload["input_path"])
    checkpoint = input_path.parent / "paragraph-recovery.sqlite3"
    if not checkpoint.is_file() or not input_path.is_file():
        return 0
    memory = TranslationMemory(memory_path, timeout=timeout)
    target_lang = payload.get("target_lang", "zh-CN").lower().replace("_", "-")
    # Include WAL changes and source identity; never trust the main SQLite mtime alone.
    # Keep the marker in the memory DB so deleting/rebuilding that DB triggers backfill.
    key = json.dumps([1, str(input_path.resolve()), target_lang])
    source_signature = json.dumps(_file_signature(input_path))
    def checkpoint_signature():
        return json.dumps([_file_signature(checkpoint), _file_signature(Path(str(checkpoint) + "-wal"))])
    signature = checkpoint_signature()
    with closing(memory.connect()) as db:
        previous = db.execute("SELECT * FROM recovery_sync WHERE source_key=?", (key,)).fetchone()
    if previous and previous["source_signature"] == source_signature and previous["checkpoint_signature"] == signature:
        return 0
    fingerprint = (previous["fingerprint"] if previous and previous["source_signature"] == source_signature
                   else document_fingerprint(input_path))
    with closing(sqlite3.connect(checkpoint.resolve().as_uri() + "?mode=ro", uri=True, timeout=timeout)) as db:
        entries = [json.loads(row[0]) for row in db.execute("SELECT payload FROM paragraphs")]
    source_stable = source_signature == json.dumps(_file_signature(input_path))
    stable = signature == checkpoint_signature()
    return memory.upsert(fingerprint, entries, target_lang=target_lang, filename=input_path.name,
                         # If WAL creation/checkpointing overlaps the read, retry
                         # paragraphs next time but retain the valid source hash.
                         sync_marker=(key, source_signature, signature if stable else "") if source_stable else None)
