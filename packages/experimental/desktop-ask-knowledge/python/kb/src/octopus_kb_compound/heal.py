"""Re-apply propose digests that only failed page-meta."""

from __future__ import annotations

from contextlib import closing, nullcontext
import errno
import hashlib
import json
from pathlib import Path
import sqlite3
import sys

from octopus_kb_compound.apply import ValidateInputError, ValidateRuntimeError, validate_proposal_file

_PAGE_META_RULE = "schema.page_meta_invalid"


class _NoBusyError(Exception):
    """Sentinel exception type when documents.commit_lock is unavailable."""


def _ensure_documents_package() -> None:
    try:
        py_root = Path(__file__).resolve().parents[3]
    except IndexError:
        return
    if (py_root / "documents" / "commit_lock.py").is_file() and str(py_root) not in sys.path:
        sys.path.insert(0, str(py_root))


def _load_commit_lock():
    try:
        from documents.commit_lock import CommitLockBusy, commit_lock
        return commit_lock, CommitLockBusy
    except ImportError:
        _ensure_documents_package()
        try:
            from documents.commit_lock import CommitLockBusy, commit_lock
            return commit_lock, CommitLockBusy
        except ImportError:
            return None, _NoBusyError


def _safe_proposal_candidate(root: Path, proposal_id: str) -> Path | None:
    if not proposal_id or "/" in proposal_id or "\\" in proposal_id or proposal_id in {".", ".."}:
        return None
    proposals_dir = root / ".octopus-kb" / "proposals"
    if proposals_dir.is_symlink() or not proposals_dir.is_dir():
        return None
    candidate = proposals_dir / f"{proposal_id}.json"
    if candidate.parent != proposals_dir or candidate.is_symlink():
        return None
    return candidate


def _collect_tombstoned_owners(root: Path) -> tuple[set[str], set[str], set[str], set[str]]:
    """Collect document ids, revision ids, plan hashes, and proposal prefixes for tombstoned owners."""
    doc_ids: set[str] = set()
    rev_ids: set[str] = set()
    plan_hashes: set[str] = set()
    prop_prefixes: set[str] = set()

    db = root / ".octopus-kb" / "documents.sqlite"
    if db.is_file() and not db.is_symlink():
        try:
            with closing(sqlite3.connect(f"{db.resolve().as_uri()}?mode=ro", uri=True, timeout=5.0)) as con:
                con.execute("PRAGMA query_only = ON")
                rows = con.execute(
                    "SELECT d.document_id, r.revision_id "
                    "FROM documents d "
                    "LEFT JOIN source_revisions r ON r.document_id = d.document_id "
                    "WHERE d.status IN ('deleted', 'deleting')"
                ).fetchall()
            for doc_id, rev_id in rows:
                if isinstance(doc_id, str) and doc_id:
                    doc_ids.add(doc_id)
                if isinstance(rev_id, str) and rev_id:
                    rev_ids.add(rev_id)
        except sqlite3.Error:
            pass

    tombstoned_plan_stems = {
        hashlib.sha256(doc_id.encode("utf-8")).hexdigest() for doc_id in doc_ids
    }
    plans_dir = root / ".octopus-kb" / "document-plans"
    if plans_dir.is_dir() and not plans_dir.is_symlink():
        try:
            plan_files = sorted(plans_dir.glob("*.json"))
        except OSError:
            plan_files = []
        for plan_file in plan_files:
            if "-" in plan_file.stem or plan_file.is_symlink() or not plan_file.is_file():
                continue
            try:
                plan_data = json.loads(plan_file.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if not isinstance(plan_data, dict):
                continue
            plan_doc_id = plan_data.get("documentId")
            plan_status = plan_data.get("status")
            is_tombstoned = (
                plan_status in {"deleted", "deleting"}
                or (isinstance(plan_doc_id, str) and plan_doc_id in doc_ids)
                or (plan_file.stem in tombstoned_plan_stems)
            )
            if not is_tombstoned:
                continue
            if isinstance(plan_doc_id, str) and plan_doc_id:
                doc_ids.add(plan_doc_id)
            plan_rev_id = plan_data.get("revisionId")
            if isinstance(plan_rev_id, str) and plan_rev_id:
                rev_ids.add(plan_rev_id)
            plan_hash = plan_data.get("planHash")
            if isinstance(plan_hash, str) and plan_hash:
                plan_hashes.add(plan_hash)
                prop_prefixes.add(f"prop-{plan_hash[:20]}-")
    return doc_ids, rev_ids, plan_hashes, prop_prefixes


def _proposal_owner_tombstoned(
    candidate_ids: tuple[object, ...],
    rejection_data: dict,
    prop_data: object,
    tombstones: tuple[set[str], set[str], set[str], set[str]],
) -> bool:
    doc_ids, rev_ids, plan_hashes, prop_prefixes = tombstones
    if not (doc_ids or rev_ids or plan_hashes or prop_prefixes):
        return False
    for raw_id in candidate_ids:
        if isinstance(raw_id, str) and raw_id:
            if any(raw_id.startswith(prefix) for prefix in prop_prefixes):
                return True
    records = [rec for rec in (rejection_data, prop_data) if isinstance(rec, dict)]
    for rec in records:
        for key in ("documentId", "document_id"):
            val = rec.get(key)
            if isinstance(val, str) and val in doc_ids:
                return True
        for key in ("revisionId", "revision_id"):
            val = rec.get(key)
            if isinstance(val, str) and val in rev_ids:
                return True
        for key in ("planHash", "plan_hash"):
            val = rec.get(key)
            if isinstance(val, str) and val in plan_hashes:
                return True
        produced_by = rec.get("produced_by")
        if isinstance(produced_by, dict):
            prompt_version = produced_by.get("prompt_version")
            if isinstance(prompt_version, str) and ":" in prompt_version:
                parts = prompt_version.split(":")
                if len(parts) >= 2 and parts[1] in rev_ids:
                    return True
        source_meta = rec.get("source")
        if isinstance(source_meta, dict):
            for key in ("documentId", "document_id"):
                val = source_meta.get(key)
                if isinstance(val, str) and val in doc_ids:
                    return True
            for key in ("revisionId", "revision_id"):
                val = source_meta.get(key)
                if isinstance(val, str) and val in rev_ids:
                    return True
    return False


def heal_page_meta_rejections(vault: Path) -> list[str]:
    """Apply rejected proposals whose only hard fail was missing page-meta.

    Propose already wrote a standard-Chinese wiki digest. Apply had rejected
    it for missing `role` / `layer` / `summary`. Filling those fields and
    applying lands the digest so lookup and retrieve see wiki pages.

    @param vault - library root.
    @returns applied or already-applied proposal ids.
    """
    root = Path(vault)
    folder = root / ".octopus-kb" / "rejections"
    if folder.is_symlink() or not folder.is_dir():
        return []
    try:
        if not any(folder.glob("*.json")):
            return []
    except OSError:
        return []

    lock_fn, busy_exc = _load_commit_lock()
    lock_ctx = (
        lock_fn(root, blocking=False)
        if (lock_fn is not None and (root / ".octopus-kb").is_dir())
        else nullcontext()
    )
    applied: list[str] = []
    try:
        with lock_ctx:
            if folder.is_symlink() or not folder.is_dir():
                return []
            try:
                rejections = sorted(folder.glob("*.json"))
            except OSError:
                return []
            if not rejections:
                return []
            tombstones = _collect_tombstoned_owners(root)
            for rejection in rejections:
                if rejection.is_symlink() or not rejection.is_file():
                    continue
                try:
                    data = json.loads(rejection.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    continue
                if not isinstance(data, dict) or not _is_page_meta_reject(data):
                    continue
                proposal_id = str(data.get("id") or rejection.stem)
                candidate = _safe_proposal_candidate(root, proposal_id)
                source = candidate if (candidate is not None and candidate.is_file()) else rejection
                if source.is_symlink() or not source.is_file():
                    continue
                try:
                    prop_data = json.loads(source.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    continue
                if _proposal_owner_tombstoned(
                    (
                        proposal_id,
                        rejection.stem,
                        data.get("id"),
                        prop_data.get("id") if isinstance(prop_data, dict) else None,
                    ),
                    data,
                    prop_data,
                    tombstones,
                ):
                    continue
                if not _proposal_source_exists(root, prop_data):
                    continue
                try:
                    result = validate_proposal_file(source, root, apply=True)
                except (ValidateInputError, ValidateRuntimeError, OSError):
                    continue
                if result.status in {"applied", "already_applied"}:
                    applied.append(proposal_id)
    except busy_exc:
        return []
    except OSError as exc:
        if exc.errno in (errno.EACCES, errno.EPERM, errno.EROFS):
            return []
        raise
    return applied


def _proposal_source_exists(root: Path, prop_data: object) -> bool:
    if not isinstance(prop_data, dict):
        return False
    source_meta = prop_data.get("source")
    if not isinstance(source_meta, dict):
        return True
    src_path = source_meta.get("path")
    if not isinstance(src_path, str) or not src_path.startswith("raw/"):
        return True
    root_resolved = root.resolve()
    target = root / src_path
    try:
        rel = target.relative_to(root)
    except ValueError:
        return False
    current = root
    for part in rel.parts:
        current = current / part
        if current.is_symlink():
            return False
    if not target.is_file():
        return False
    try:
        if not target.resolve(strict=True).is_relative_to(root_resolved):
            return False
    except OSError:
        return False
    db = root / ".octopus-kb" / "documents.sqlite"
    if db.is_file():
        try:
            from documents.search import library_text_files, path_set_contains

            allowed_raw = {
                p.relative_to(root).as_posix()
                for p in library_text_files(root)
                if p.relative_to(root).parts[:1] == ("raw",)
            }
            allowed_folded: dict[str, list[str]] = {}
            for item in allowed_raw:
                allowed_folded.setdefault(item.casefold(), []).append(item)
            if not path_set_contains(root, target, src_path, allowed_raw, allowed_folded):
                return False
        except ImportError:
            try:
                with closing(sqlite3.connect(f"{db.resolve().as_uri()}?mode=ro", uri=True, timeout=5.0)) as con:
                    con.execute("PRAGMA query_only = ON")
                    rows = con.execute(
                        "SELECT r.document_id, r.revision_id, r.object_path, d.status "
                        "FROM source_revisions r LEFT JOIN documents d ON d.document_id = r.document_id"
                    ).fetchall()
                for doc_id, rev_id, obj_path, doc_status in rows:
                    if doc_status in {"deleted", "deleting"}:
                        candidates = [f"raw/{doc_id}-{rev_id}.md"]
                        if isinstance(obj_path, str) and obj_path.startswith("raw/"):
                            candidates.append(obj_path)
                        if any(c.casefold() == src_path.casefold() for c in candidates):
                            return False
            except sqlite3.Error:
                pass
    return True


def _is_page_meta_reject(data: dict) -> bool:
    if data.get("rule_id") == _PAGE_META_RULE:
        return True
    results = data.get("rule_results")
    if not isinstance(results, list):
        return False
    return any(
        isinstance(row, dict) and row.get("rule_id") == _PAGE_META_RULE
        for row in results
    )
