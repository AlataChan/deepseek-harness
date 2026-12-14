from __future__ import annotations

from fnmatch import fnmatch
from pathlib import Path

from octopus_kb_compound.frontmatter import parse_document
from octopus_kb_compound.models import PageRecord, VaultProfile
from octopus_kb_compound.profile import load_vault_profile


def _assert_no_symlink(page_path: Path, root: Path | None = None) -> None:
    if page_path.is_symlink():
        raise ValueError(f"Symlinked markdown file refused: {page_path}")
    if root is None:
        return
    root_path = Path(root)
    if root_path.is_symlink():
        raise ValueError(f"Symlinked vault root refused: {root_path}")
    rel = page_path.relative_to(root_path)
    current = root_path
    for part in rel.parts:
        current = current / part
        if current.is_symlink():
            raise ValueError(f"Symlinked path refused inside vault: {current}")
    if not page_path.resolve(strict=True).is_relative_to(root_path.resolve()):
        raise ValueError(f"Path escapes vault root: {page_path}")


def load_page(path: str | Path, root: str | Path | None = None) -> PageRecord:
    page_path = Path(path)
    _assert_no_symlink(page_path, Path(root) if root is not None else None)
    raw = page_path.read_text(encoding="utf-8", errors="replace")
    frontmatter, body = parse_document(raw)
    title = str(frontmatter.get("title") or page_path.stem)
    stored_path = str(page_path)
    if root is not None:
        try:
            stored_path = page_path.relative_to(Path(root)).as_posix()
        except ValueError:
            stored_path = str(page_path)
    return PageRecord(
        path=stored_path,
        title=title,
        body=body,
        frontmatter=frontmatter,
    )


def scan_markdown_files(root: str | Path, profile: VaultProfile | None = None) -> list[PageRecord]:
    root_path = Path(root)
    if root_path.is_symlink():
        raise ValueError(f"Symlinked vault root refused: {root_path}")
    profile = profile or load_vault_profile(root_path)
    allowed_raw_set: set[str] | None = None
    allowed_raw_folded: dict[str, list[str]] = {}
    if (root_path / ".octopus-kb" / "documents.sqlite").is_file():
        try:
            from documents.search import library_text_files, path_set_contains
            allowed_raw_set = {
                p.relative_to(root_path).as_posix()
                for p in library_text_files(root_path)
                if p.relative_to(root_path).parts[:1] == ("raw",)
            }
            for rel_item in allowed_raw_set:
                allowed_raw_folded.setdefault(rel_item.casefold(), []).append(rel_item)
        except ImportError:
            allowed_raw_set = None
            path_set_contains = None
    else:
        path_set_contains = None
    pages: list[PageRecord] = []
    for path in sorted(root_path.rglob("*.md")):
        relative_path = path.relative_to(root_path)
        if _is_hidden_path(relative_path):
            continue
        if _is_excluded(relative_path, profile):
            continue
        try:
            _assert_no_symlink(path, root_path)
            if allowed_raw_set is not None and relative_path.parts[:1] == ("raw",):
                rel_posix = relative_path.as_posix()
                if path_set_contains is not None:
                    if not path_set_contains(root_path, path, rel_posix, allowed_raw_set, allowed_raw_folded):
                        continue
                elif rel_posix not in allowed_raw_set:
                    continue
            pages.append(load_page(path, root=root_path))
        except FileNotFoundError:
            continue
    return pages


def _is_hidden_path(path: Path) -> bool:
    return any(part.startswith(".") for part in path.parts)


def _is_excluded(path: Path, profile: VaultProfile) -> bool:
    path_text = path.as_posix()
    return any(fnmatch(path_text, pattern) for pattern in profile.exclude_globs)
