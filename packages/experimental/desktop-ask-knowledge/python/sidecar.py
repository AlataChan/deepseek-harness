#!/usr/bin/env python3
"""JSON stdin/stdout entry for the octopus_DSH ask-knowledge sidecar."""

from __future__ import annotations

import hashlib
import io
import json
import os
import sys
import tempfile
import traceback
from pathlib import Path


def _kb_root() -> Path:
    env = os.environ.get("OCTOPUS_KB_ROOT", "").strip()
    if env:
        return Path(env)
    here = Path(__file__).resolve().parent
    vendored = here / "kb"
    if (vendored / "prompts" / "propose.md").is_file():
        return vendored
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass is not None:
        return Path(meipass)
    return here


def _ensure_path() -> Path:
    root = _kb_root()
    src = root / "src"
    if src.is_dir() and str(src) not in sys.path:
        sys.path.insert(0, str(src))
    os.environ.setdefault("OCTOPUS_KB_ROOT", str(root))
    return root


def _read_page_text_optional(vault: Path, rel_path: str, limit: int = 4000) -> str | None:
    path = vault / rel_path
    if not path.is_file():
        return None
    from documents.search import safe_read
    try:
        text = safe_read(vault, path).decode("utf-8", errors="replace")
    except FileNotFoundError:
        return None
    return text if len(text) <= limit else text[:limit]


def _read_page_text(vault: Path, rel_path: str, limit: int = 4000) -> str:
    return _read_page_text_optional(vault, rel_path, limit=limit) or ""


def _kind_for(path: str, bundle: dict) -> str:
    concepts = {item.get("path") for item in bundle.get("concepts", [])}
    entities = {item.get("path") for item in bundle.get("entities", [])}
    raws = {item.get("path") for item in bundle.get("raw_sources", [])}
    if path in concepts:
        return "concept"
    if path in entities:
        return "entity"
    if path in raws:
        return "raw"
    if path.endswith("AGENTS.md"):
        return "concept"
    return "raw"


def cmd_self_test(req: dict) -> dict:
    root = _ensure_path()
    import octopus_kb_compound  # noqa: F401

    prompt = root / "prompts" / "propose.md"
    schema = root / "schemas" / "llm" / "proposal.json"
    if not prompt.is_file():
        raise RuntimeError(f"missing {prompt}")
    if not schema.is_file():
        raise RuntimeError(f"missing {schema}")
    from octopus_kb_compound.proposals import _schema_path, kb_resource_root
    from octopus_kb_compound.apply import _builtins_rules_path
    from octopus_kb_compound.propose import fill_create_page_frontmatter

    proposal_schema = _schema_path()
    if not proposal_schema.is_file():
        raise RuntimeError(f"missing proposal schema {proposal_schema}")
    rules = _builtins_rules_path()
    if not rules.is_file():
        raise RuntimeError(f"missing apply rules {rules}")
    rules_schema = kb_resource_root() / "schemas" / "rules" / "v1.json"
    if not rules_schema.is_file():
        raise RuntimeError(f"missing rules schema {rules_schema}")
    try:
        import markitdown  # noqa: F401

        has_markitdown = True
    except ImportError:
        has_markitdown = False
    try:
        import pdfminer  # noqa: F401
        import pdfplumber  # noqa: F401

        has_pdf = True
    except ImportError:
        has_pdf = False
    try:
        import openpyxl  # noqa: F401

        has_xlsx = True
    except ImportError:
        has_xlsx = False
    try:
        import pypdf
        from documents import convert as document_convert

        has_pypdf = callable(pypdf.PdfReader)
        has_document_pdf = document_convert.pypdf is not None and callable(document_convert.inspect_pdf)
    except ImportError:
        has_pypdf = False
        has_document_pdf = False
    from documents.runtime_check import check_sqlite_runtime

    sqlite_runtime = check_sqlite_runtime()
    filled = {
        "operations": [
            {
                "op": "create_page",
                "frontmatter": {"title": "t", "type": "concept", "lang": "zh"},
                "body": "b",
            }
        ]
    }
    fill_create_page_frontmatter(filled)
    frontmatter = filled["operations"][0]["frontmatter"]
    if frontmatter.get("role") != "concept" or frontmatter.get("layer") != "wiki":
        raise RuntimeError("fill_create_page_frontmatter did not set role and layer")
    _assert_retrieve_fold()
    _assert_convert_file()
    key = os.environ.get("DEEPSEEK_API_KEY", "")
    result = {
        "ok": True,
        "compound": True,
        "prompts": True,
        "schemas": True,
        "proposalSchema": True,
        "applyRules": True,
        "rulesSchema": True,
        "pageMetaFill": True,
        "retrieveFold": True,
        "convertFile": True,
        "markitdown": has_markitdown,
        "pdf": has_pdf,
        "pypdf": has_pypdf,
        "documentPdf": has_document_pdf,
        "sqliteRuntime": sqlite_runtime["ok"],
        "xlsx": has_xlsx,
        "hasDeepseekKey": bool(key),
    }
    if req.get("expectKey") is True:
        result["hasDeepseekKey"] = bool(key)
    if os.environ.get("ASK_KNOWLEDGE_SIDECAR_KEY_HASH") == "1":
        result["keyHash"] = hashlib.sha256(key.encode("utf-8")).hexdigest()
    return result


def _assert_retrieve_fold() -> None:
    from octopus_kb_compound.retrieve import build_retrieval_bundle

    # ⾯向…“⼀⽼⼀⼩” — Kangxi radicals that NFKC-fold to 一老一小
    body = "\u2faf\u5411\u2fbc\u8d28\u91cf\u53d1\u5c55\u7684\u201c\u2f00\u2f7c\u2f00\u2f29\u201d\u653f\u7b56"
    vault = Path(tempfile.mkdtemp(prefix="kb-retrieve-fold-"))
    page = vault / "raw" / "kangxi.md"
    page.parent.mkdir(parents=True, exist_ok=True)
    page.write_text(
        "---\ntitle: policy\nrole: raw_source\n---\n" + body + "\n",
        encoding="utf-8",
    )
    bundle = build_retrieval_bundle(vault, "一老一小")
    if not bundle.raw_source_items:
        raise RuntimeError("retrieve did not fold Kangxi radicals to CJK")


def _assert_convert_file() -> None:
    folder = Path(tempfile.mkdtemp(prefix="kb-convert-"))
    source = folder / "note.md"
    source.write_text("# 仅本会话\n正文\n", encoding="utf-8")
    result = cmd_convert_file({"path": str(source)})
    if not result.get("ok") or "正文" not in result.get("body", ""):
        raise RuntimeError("convert-file did not return markdown body")
    if (folder / "raw").is_dir():
        raise RuntimeError("convert-file wrote a vault")


def cmd_bootstrap(req: dict) -> dict:
    vault = Path(req["vault"])
    vault.mkdir(parents=True, exist_ok=True)
    (vault / "wiki").mkdir(exist_ok=True)
    (vault / "raw").mkdir(exist_ok=True)
    (vault / ".octopus-kb").mkdir(exist_ok=True)
    config = vault / ".octopus-kb" / "config.toml"
    if not config.is_file():
        config.write_text(
            "version = 1\n"
            "[llm]\n"
            'default_profile = "deepseek"\n'
            "[llm.profiles.deepseek]\n"
            'base_url = "https://api.deepseek.com"\n'
            'model = "deepseek-v4-flash"\n'
            'api_key_env = "DEEPSEEK_API_KEY"\n',
            encoding="utf-8",
        )
    return {"ok": True, "vault": str(vault)}


def cmd_recover(req: dict) -> dict:
    _ensure_path()
    from octopus_kb_compound.apply import recover_proposal

    result = recover_proposal(req["proposalId"], req["vault"]).to_dict()
    return {"ok": True, **result}


def _cell_text(value: object) -> str:
    if value is None:
        return ""
    return str(value).replace("|", "\\|").replace("\n", " ")


def _markdown_table(rows: list[list[str]]) -> str:
    if not rows:
        return ""
    width = max(len(row) for row in rows)
    padded = [row + [""] * (width - len(row)) for row in rows]
    header = padded[0]
    lines = [
        "| " + " | ".join(header) + " |",
        "| " + " | ".join(["---"] * width) + " |",
    ]
    for row in padded[1:]:
        lines.append("| " + " | ".join(row) + " |")
    return "\n".join(lines)


def _decode_text_file(source: Path) -> str:
    raw = source.read_bytes()
    if raw.startswith(b"\xef\xbb\xbf"):
        return raw.decode("utf-8-sig")
    try:
        from charset_normalizer import from_bytes

        best = from_bytes(raw).best()
        if best is not None:
            return str(best)
    except ImportError:
        pass
    for encoding in ("utf-8", "gb18030", "gbk"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _csv_to_markdown(source: Path) -> tuple[str, dict[str, str]]:
    import csv
    import io

    rows = [[_cell_text(cell) for cell in row] for row in csv.reader(io.StringIO(_decode_text_file(source)))]
    return _markdown_table(rows), {
        "title": source.stem,
        "source_file": source.name,
        "original_format": "csv",
        "ingest_method": "csv",
    }


def _xlsx_to_markdown(source: Path) -> tuple[str, dict[str, str]]:
    from openpyxl import load_workbook

    workbook = load_workbook(source, read_only=True, data_only=True)
    parts: list[str] = []
    try:
        for name in workbook.sheetnames:
            sheet = workbook[name]
            rows = [[_cell_text(cell) for cell in row] for row in sheet.iter_rows(values_only=True)]
            rows = [row for row in rows if any(cell.strip() for cell in row)]
            if not rows:
                continue
            parts.append(f"## {name}\n\n{_markdown_table(rows)}")
    finally:
        workbook.close()
    body = "\n\n".join(parts)
    return body, {
        "title": source.stem,
        "source_file": source.name,
        "original_format": "xlsx",
        "ingest_method": "openpyxl",
    }


def _convert_source(source: Path, *, session_attachment: bool = False) -> dict:
    from octopus_kb_compound.ingest import OptionalDependencyMissing, convert_file_to_markdown

    ext = source.suffix.lower()
    if ext in {".md", ".txt"}:
        body = source.read_text(encoding="utf-8", errors="replace")
        metadata = {
            "title": source.stem,
            "source_file": source.name,
            "original_format": ext.lstrip("."),
            "ingest_method": "copy",
        }
    elif ext == ".xlsx":
        try:
            body, metadata = _xlsx_to_markdown(source)
        except ImportError as exc:
            return {"ok": False, "error": str(exc), "code": "type-unsupported"}
        except Exception as exc:  # noqa: BLE001 — sidecar ingest boundary
            return {"ok": False, "error": str(exc), "code": "ingest-failed"}
    elif ext == ".csv":
        try:
            body, metadata = _csv_to_markdown(source)
        except Exception as exc:  # noqa: BLE001 — sidecar ingest boundary
            return {"ok": False, "error": str(exc), "code": "ingest-failed"}
    else:
        try:
            body, metadata = convert_file_to_markdown(str(source))
        except OptionalDependencyMissing as exc:
            return {"ok": False, "error": str(exc), "code": "type-unsupported"}
        except Exception as exc:  # noqa: BLE001 — sidecar ingest boundary
            return {"ok": False, "error": str(exc), "code": "ingest-failed"}
    if body.strip() == "":
        if ext == ".pdf":
            empty = (
                "这份 PDF 没有可提取的文字。扫描件还不能作为会话附件。"
                if session_attachment
                else "这份 PDF 没有可提取的文字。扫描件还不能入库。"
            )
        elif ext in {".csv", ".xlsx"}:
            empty = "这份表格是空的。"
        else:
            empty = "这份文件没有可提取的文字。"
        return {"ok": False, "error": empty, "code": "ingest-failed"}
    return {"ok": True, "body": body, "metadata": metadata}


def cmd_ingest_file(req: dict) -> dict:
    _ensure_path()
    from octopus_kb_compound.ingest import generate_raw_page

    source = Path(req["path"])
    vault = Path(req["vault"])
    converted = _convert_source(source)
    if not converted.get("ok"):
        return converted
    dest = generate_raw_page(converted["body"], converted["metadata"], vault / "raw", lang="zh")
    rel = dest.relative_to(vault).as_posix()
    return {"ok": True, "rawRelPath": rel}


def cmd_convert_file(req: dict) -> dict:
    _ensure_path()
    source = Path(req["path"])
    ext = source.suffix.lower()
    if ext not in {".md", ".txt", ".html", ".htm", ".pdf"}:
        return {
            "ok": False,
            "error": "仅支持 Markdown、TXT、HTML、PDF。表格请走问数据。",
            "code": "type-unsupported",
        }
    converted = _convert_source(source, session_attachment=True)
    if not converted.get("ok"):
        return converted
    metadata = converted["metadata"]
    return {
        "ok": True,
        "body": converted["body"],
        "title": metadata["title"],
        "sourceFile": metadata["source_file"],
    }


def cmd_propose(req: dict) -> dict:
    _ensure_path()
    from octopus_kb_compound.propose import ProposeInputError, ProposeRuntimeError, propose_from_raw

    try:
        result = propose_from_raw(req["rawFile"], req["vault"]).to_dict()
    except (ProposeInputError, ProposeRuntimeError) as exc:
        return {"ok": False, "error": str(exc)}
    return {"ok": True, **result}


def cmd_validate_apply(req: dict) -> dict:
    _ensure_path()
    from octopus_kb_compound.apply import ValidateInputError, ValidateRuntimeError, validate_proposal_file

    try:
        result = validate_proposal_file(req["proposal"], req["vault"], apply=True).to_dict()
    except (ValidateInputError, ValidateRuntimeError) as exc:
        return {"ok": False, "error": str(exc)}
    return {"ok": True, **result}


def cmd_retrieve_bundle(req: dict) -> dict:
    _ensure_path()
    from octopus_kb_compound import retrieve as retrieve_mod
    from octopus_kb_compound.retrieve import build_retrieval_bundle

    vault = Path(req["vault"])
    if "terms" in req and req["terms"] is None:
        raise ValueError("terms must be a list of strings")
    if "match" in req and req["match"] is None:
        raise ValueError("match must be all or any")
    terms = req.get("terms")
    match = req.get("match")
    query = req.get("query")
    from octopus_kb_compound.heal import heal_page_meta_rejections

    heal_page_meta_rejections(vault)
    if terms is not None:
        if not isinstance(terms, list) or not all(isinstance(t, str) for t in terms):
            raise ValueError("terms must be a list of strings")
        term_list = list(terms)
        bundle = build_retrieval_bundle(vault, query, terms=term_list, match=match)
        passage_queries = term_list
        passage_match = bundle.match or "all"
    else:
        bundle = build_retrieval_bundle(vault, query, match=match)
        passage_queries = [bundle.query]
        passage_match = "any"
    try:
        retrieve_mod._touch_marker(vault)
    except OSError:
        pass
    data = bundle.to_dict()
    inner = data.get("bundle", {})
    items = []
    seen: set[str] = set()
    folded_required = (
        [
            folded
            for t in passage_queries
            if (folded := retrieve_mod.fold_query_text(t.strip()))
        ]
        if (terms is not None and passage_match == "all" and len(passage_queries) >= 1)
        else []
    )
    from documents.search import extract_wiki_frontmatter, library_text_files

    try:
        allowed_raw = {
            p.relative_to(vault).as_posix()
            for p in library_text_files(vault)
            if p.relative_to(vault).as_posix().startswith("raw/")
        }
    except Exception:
        allowed_raw = set()

    # Stay strictly under the Host's 2 MiB stdout pipe limit across all item groups combined.
    max_response_bytes = 1_500_000
    items_bytes = 0

    def _try_append_item(entry: dict) -> int:
        nonlocal items_bytes
        if isinstance(entry.get("title"), str) and len(entry["title"]) > 256:
            entry["title"] = entry["title"][:256]
        if isinstance(entry.get("reason"), str) and len(entry["reason"]) > 64:
            entry["reason"] = entry["reason"][:64]
        if isinstance(entry.get("text"), str) and len(entry["text"]) > 4000:
            entry["text"] = entry["text"][:4000]
        entry_bytes = len(json.dumps(entry, ensure_ascii=False).encode("utf-8")) + 2
        if items_bytes + entry_bytes > max_response_bytes:
            return 0
        items.append(entry)
        items_bytes += entry_bytes
        return entry_bytes

    for group, kind in (
        (inner.get("concepts", []), "concept"),
        (inner.get("entities", []), "entity"),
    ):
        for item in group:
            path = item.get("path")
            if not path or path in seen or (path.startswith("raw/") and path not in allowed_raw):
                continue
            body_text = _read_page_text_optional(vault, path)
            if body_text is None:
                continue
            title_text = item.get("title") or path
            reason_text = item.get("reason") or ""
            if folded_required and reason_text != "term_match":
                meta = extract_wiki_frontmatter(body_text)
                aliases_val = meta.get("aliases", [])
                aliases_str = " ".join(aliases_val) if isinstance(aliases_val, list) else str(aliases_val or "")
                folded_page = retrieve_mod.fold_query_text(f"{title_text}\n{aliases_str}\n{body_text}")
                if not all(term in folded_page for term in folded_required):
                    continue
            entry = {
                "path": path,
                "title": title_text,
                "reason": reason_text,
                "kind": kind,
                "text": body_text,
            }
            if not _try_append_item(entry):
                break
            seen.add(path)

    # Integrated full-text passage retrieval for raw and wiki pages
    seen_paths: set[str] = {item["path"] for item in items if isinstance(item.get("path"), str)}

    def _append_raw_sources_fallback(*, only_direct_matches: bool = False) -> None:
        from documents.search import safe_read, split_into_passages

        folded_queries = [
            folded
            for t in passage_queries
            if (folded := retrieve_mod.fold_query_text(t.strip()))
        ]

        def _title_matches(entry_item: dict) -> bool:
            folded_t = retrieve_mod.fold_query_text(str(entry_item.get("title") or ""))
            return bool(folded_queries) and (
                all(term in folded_t for term in folded_queries)
                if passage_match == "all"
                else any(term in folded_t for term in folded_queries)
            )

        raw_candidates = list(inner.get("raw_sources", []))
        raw_candidates.sort(
            key=lambda it: 0 if (it.get("reason") != "backlink" or _title_matches(it)) else 1
        )
        added_fallback = 0
        fallback_bytes = 0
        for item in raw_candidates:
            if added_fallback >= 12 or fallback_bytes >= 512_000:
                break
            path = item.get("path")
            if not path or path in seen or path in seen_paths or (path.startswith("raw/") and path not in allowed_raw):
                continue
            folded_title = retrieve_mod.fold_query_text(str(item.get("title") or ""))
            if only_direct_matches and item.get("reason") == "backlink" and not _title_matches(item):
                continue
            full_path = vault / path
            if not full_path.is_file():
                continue
            try:
                full_text = safe_read(vault, full_path).decode("utf-8", errors="replace")
            except FileNotFoundError:
                continue
            if not full_text:
                continue
            if folded_required:
                passages = split_into_passages(full_text, path)
                matched_passage = next(
                    (
                        p for p in passages
                        if all(term in p["folded_text"] for term in folded_required)
                    ),
                    None,
                )
                if matched_passage is not None:
                    body_text = matched_passage["text"][:4000]
                elif all(term in folded_title for term in folded_required):
                    body_text = full_text[:4000]
                else:
                    continue
            else:
                body_text = full_text[:4000]
            entry = {
                "path": path,
                "title": str(item.get("title") or path)[:256],
                "reason": str(item.get("reason") or "")[:64],
                "kind": "raw",
                "text": body_text[:4000],
            }
            entry_bytes = len(json.dumps(entry, ensure_ascii=False).encode("utf-8")) + 2
            if fallback_bytes + entry_bytes > 512_000:
                break
            if not _try_append_item(entry):
                break
            seen.add(path)
            seen_paths.add(path)
            added_fallback += 1
            fallback_bytes += entry_bytes

    try:
        from documents.search import search_passages
        passage_res = search_passages(
            vault,
            passage_queries,
            limit=12,
            layer="all",
            match=passage_match,
            skip_rebuild_if_busy=True,
            include_cursor=False,
        )
        p_items = passage_res.get("items", [])
        for p in p_items:
            p_path = p.get("path")
            p_key = p.get("passageId") or p_path
            if p_key in seen or (isinstance(p_path, str) and p_path.startswith("wiki/") and p_path in seen_paths):
                continue
            entry = {
                "path": p_path,
                "title": p.get("title"),
                "reason": "passage_match",
                "kind": "concept" if isinstance(p_path, str) and p_path.startswith("wiki/") else "raw",
                "text": p.get("text", ""),
                "passageId": p.get("passageId"),
            }
            if not _try_append_item(entry):
                break
            seen.add(p_key)
            if isinstance(p_path, str):
                seen_paths.add(p_path)
        _append_raw_sources_fallback(only_direct_matches=bool(p_items))
    except Exception:
        _append_raw_sources_fallback()

    response = {
        "ok": True,
        "query": bundle.query,
        "items": items,
        "warnings": data.get("warnings", []),
        "token_estimate": data.get("token_estimate", 0),
    }
    if bundle.terms is not None:
        response["terms"] = list(bundle.terms)
        response["match"] = bundle.match
    while items and len(json.dumps(response, ensure_ascii=False).encode("utf-8")) > 1_800_000:
        items.pop()
    return response


def cmd_passage_search(req: dict) -> dict:
    _ensure_path()
    from documents.search import search_passages

    vault = Path(req["vault"])
    if "queries" in req:
        raw_queries = req["queries"]
        if not isinstance(raw_queries, list) or not all(isinstance(q, str) for q in raw_queries):
            raise ValueError("queries must be a list of strings")
        queries = list(raw_queries)
    elif "query" in req:
        if not isinstance(req["query"], str):
            raise ValueError("query must be a string")
        queries = [req["query"]]
    else:
        queries = []
    if "match" in req and req["match"] is None:
        raise ValueError("match must be all or any")
    limit = int(req.get("limit", 12))
    cursor = req.get("cursor")
    doc_filter = req.get("documentFilter") or req.get("document_filter")
    max_chars = int(req.get("maxChars", 24000))
    layer = req.get("layer", "auto")
    match = req.get("match", "any")
    return search_passages(
        vault,
        queries,
        limit=limit,
        cursor=cursor,
        document_filter=doc_filter,
        max_chars=max_chars,
        max_bytes=int(req.get("maxBytes", 5000)),
        layer=layer,
        match=match,
    )


def cmd_index_vault(req: dict) -> dict:
    _ensure_path()
    from documents.search import index_raw_vault

    vault = Path(req["vault"])
    return index_raw_vault(vault)


def cmd_runtime_check(req: dict) -> dict:
    _ensure_path()
    from documents.runtime_check import check_sqlite_runtime

    return check_sqlite_runtime()


def cmd_register_source_revision(req: dict) -> dict:
    _ensure_path()
    from documents.store import register_source_revision

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    return register_source_revision(
        db_path,
        document_id=req["documentId"],
        library_id=req["libraryId"],
        filename=req["filename"],
        sha256_hash=req["sha256"],
        byte_length=int(req["byteLength"]),
        object_path=req["objectPath"],
        mime_type=req.get("mimeType"),
    )


def cmd_get_document(req: dict) -> dict:
    _ensure_path()
    from documents.store import get_document

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    doc = get_document(db_path, req["documentId"])
    return {"ok": True, "document": doc}


def cmd_list_documents(req: dict) -> dict:
    _ensure_path()
    from documents.store import list_documents

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    docs = list_documents(db_path, req["libraryId"])
    return {"ok": True, "documents": docs}


def cmd_get_source_revision(req: dict) -> dict:
    _ensure_path()
    from documents.store import get_source_revision

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    rev = get_source_revision(db_path, req["revisionId"])
    return {"ok": True, "revision": rev}


def cmd_verify_source_integrity(req: dict) -> dict:
    _ensure_path()
    from documents.store import verify_source_integrity

    vault = Path(req["vault"])
    return verify_source_integrity(vault, req["revisionId"])


def _render_navigation_markdown(nav: dict) -> str:
    lines = ["# 知识库目录 / Library Directory", ""]
    wiki_pages = nav.get("wikiPages") or []
    if wiki_pages:
        lines.append("## Wiki Pages")
        for page in wiki_pages:
            aliases = page.get("aliases")
            alias_suffix = f" (aliases: {', '.join(aliases)})" if aliases else ""
            status = page.get("coverageStatus")
            status_suffix = f" [{status}]" if status and status != "wiki-ready" else ""
            lines.append(f"- [[{page['title']}]] (`{page['path']}`){alias_suffix}{status_suffix}")
        lines.append("")
    documents = nav.get("documents") or []
    if documents:
        lines.append("## Documents")
        for doc in documents:
            lines.append(f"- {doc['title']} (`{doc['path']}`)")
            for heading in doc.get("headings") or []:
                lines.append(f"  - {heading['title']} (`{heading['passageId']}`)")
        lines.append("")
    return "\n".join(lines).strip() + "\n"


def cmd_lookup(req: dict) -> dict:
    _ensure_path()
    from octopus_kb_compound.lookup import lookup_term
    from octopus_kb_compound.neighbors import compute_neighbors
    from documents.search import (
        build_library_navigation,
        decode_cursor,
        extract_wiki_frontmatter,
        extract_wikilinks,
        make_cursor,
        safe_read,
    )

    vault = Path(req["vault"])
    term = req["term"]
    cursor = req.get("cursor")
    max_chars = int(req.get("maxChars", 24000))
    max_bytes = int(req.get("maxBytes", 5000))
    if not 1 <= max_chars <= 24000 or not 512 <= max_bytes <= 64000:
        raise ValueError("Invalid wiki lookup allowance")
    from octopus_kb_compound.heal import heal_page_meta_rejections

    heal_page_meta_rejections(vault)

    normalized_term = term.strip()
    is_index_request = normalized_term.upper() == "INDEX" or normalized_term in {"目录", "INDEX.md", "wiki/INDEX.md"}
    text = ""
    path = None
    citations: list[str] = []
    related_links: list[str] = []
    coverage_status = "wiki-ready"
    neighbors: dict[str, list[str]] | None = None
    navigation: dict | None = None
    ambiguous = False
    collisions: list = []

    if is_index_request:
        path = "wiki/INDEX.md"
        index_file = vault / "wiki" / "INDEX.md"
        index_text = ""
        if index_file.is_file() and not index_file.is_symlink():
            try:
                index_text = safe_read(vault, index_file).decode("utf-8", errors="replace")
            except FileNotFoundError:
                index_text = ""
            if index_text:
                related_links = extract_wikilinks(index_text)[:32]
        nav = build_library_navigation(vault, max_bytes=max(256, min(1600, max_bytes // 2)))
        if nav:
            navigation = nav
        if index_text.strip():
            text = index_text
        elif nav:
            text = _render_navigation_markdown(nav)
        else:
            text = "# 知识库目录\n\n当前知识库暂无已发布文档或 Wiki 词条。\n"
    else:
        from documents.search import library_text_files, path_set_contains

        try:
            allowed_paths = {p.relative_to(vault).as_posix() for p in library_text_files(vault)}
        except Exception:
            allowed_paths = set()
        allowed_folded: dict[str, list[str]] = {}
        for ap in allowed_paths:
            allowed_folded.setdefault(ap.casefold(), []).append(ap)

        def _is_allowed_lookup_path(cand: str) -> bool:
            if not cand.startswith("raw/"):
                return True
            return path_set_contains(vault, vault / cand, cand, allowed_paths, allowed_folded)

        def _collision_path(entry: object) -> str | None:
            if isinstance(entry, str):
                return entry
            if isinstance(entry, dict) and isinstance(entry.get("path"), str):
                return entry["path"]
            return None

        raw_result = lookup_term(term, vault).to_dict()
        collisions = [
            entry for entry in (raw_result.get("collisions") or [])
            if _collision_path(entry) is None or _is_allowed_lookup_path(_collision_path(entry) or "")
        ]
        canonical = raw_result.get("canonical")
        if isinstance(canonical, dict) and isinstance(canonical.get("path"), str):
            if not _is_allowed_lookup_path(canonical["path"]):
                canonical = None
        if canonical is None and len(collisions) == 1:
            sole_path = _collision_path(collisions[0])
            if sole_path is not None:
                canonical = {"path": sole_path}
                collisions = []
        if canonical is not None and len(collisions) <= 1:
            collisions = []
            ambiguous = False
        else:
            ambiguous = len(collisions) > 1 or (raw_result.get("ambiguous", False) and canonical is None and len(collisions) > 0)
        if isinstance(canonical, dict):
            path = canonical.get("path")
            if path:
                full_file = vault / path
                if full_file.is_file():
                    try:
                        raw_text = safe_read(vault, full_file).decode("utf-8", errors="replace")
                    except FileNotFoundError:
                        raw_text = None
                    if raw_text is None:
                        path = None
                        text = ""
                    else:
                        meta = extract_wiki_frontmatter(raw_text)
                        c_val = meta.get("citations", [])
                        citations = [c_val] if isinstance(c_val, str) else list(c_val)
                        coverage_status = meta.get("coverage_status", "wiki-ready")
                        related_links = extract_wikilinks(raw_text)[:64]
                        text = raw_text
                else:
                    text = _read_page_text(vault, path)
                if path and path.startswith("wiki/"):
                    try:
                        nb = compute_neighbors(path, vault)
                        inbound = [
                            str(item["path"])
                            for item in nb.inbound[:12]
                            if isinstance(item, dict) and isinstance(item.get("path"), str)
                        ]
                        outbound = [
                            str(item["path"])
                            for item in nb.outbound[:12]
                            if isinstance(item, dict) and isinstance(item.get("path"), str)
                        ]
                        if inbound or outbound:
                            neighbors = {"inbound": inbound, "outbound": outbound}
                    except (ValueError, OSError):
                        pass

    start = 0
    q_hash = hashlib.sha256(term.encode()).hexdigest()[:16]
    if cursor:
        _, start = decode_cursor(cursor, str(vault), hashlib.sha256(text.encode()).hexdigest(), q_hash)
    end = min(len(text), start + max_chars)
    result: dict = {
        "ok": True,
        "term": term,
        "canonicalPath": path,
        "text": "",
        "cursor": None,
        "citations": citations,
        "relatedLinks": related_links,
        "coverageStatus": coverage_status,
        "ambiguous": ambiguous,
        "collisions": collisions,
        "warnings": [],
    }
    if neighbors is not None:
        result["neighbors"] = neighbors
    if navigation is not None:
        result["navigation"] = navigation

    def fit_lookup(candidate_result: dict, *, require_progress: bool = True) -> dict | None:
        min_end = start + 1 if (require_progress and start < len(text)) else start
        local_end = end
        while local_end >= min_end:
            candidate_result["text"] = text[start:local_end] or None
            candidate_result["cursor"] = (
                make_cursor(str(vault), hashlib.sha256(text.encode()).hexdigest(), q_hash, 0, text_offset=local_end)
                if local_end < len(text)
                else None
            )
            if len(json.dumps(candidate_result, ensure_ascii=False).encode("utf-8")) <= max_bytes:
                return candidate_result
            if local_end == min_end:
                break
            step = max(1, (local_end - min_end) // 8)
            local_end = max(min_end, local_end - step)
        return None

    fitted = fit_lookup(result)
    if fitted is not None:
        return fitted
    # Under tight payload budgets, drop optional graph/navigation metadata first,
    # then shrink relatedLinks/citations so non-empty text fits and cursors advance.
    for optional_key in ("navigation", "neighbors"):
        if optional_key in result:
            result.pop(optional_key, None)
            fitted = fit_lookup(result)
            if fitted is not None:
                return fitted
    for list_key in ("relatedLinks", "citations"):
        while result.get(list_key):
            current = result[list_key]
            result[list_key] = current[: len(current) // 2] if len(current) > 1 else []
            fitted = fit_lookup(result)
            if fitted is not None:
                return fitted
    raise ValueError("Wiki lookup metadata exceeds allowance")



def cmd_inbox_list(req: dict) -> dict:
    _ensure_path()
    from octopus_kb_compound.inbox import list_inbox

    result = list_inbox(req["vault"])
    if isinstance(result, dict):
        items = result.get("items") or result.get("deferred") or []
        return {"ok": True, "deferredCount": len(items), "items": items}
    if isinstance(result, list):
        return {"ok": True, "deferredCount": len(result), "items": result}
    return {"ok": True, "deferredCount": 0, "items": []}


def cmd_get_startup_attempt(req: dict) -> dict:
    _ensure_path()
    from documents.jobs import get_or_increment_startup_attempt

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    attempt = get_or_increment_startup_attempt(db_path, req["libraryId"], req.get("increment", False))
    return {"ok": True, "startupAttempt": attempt}


def cmd_increment_startup_attempt(req: dict) -> dict:
    _ensure_path()
    from documents.jobs import get_or_increment_startup_attempt

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    attempt = get_or_increment_startup_attempt(db_path, req["libraryId"], increment=True)
    return {"ok": True, "startupAttempt": attempt}


def cmd_create_job(req: dict) -> dict:
    _ensure_path()
    from documents.jobs import create_job

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    return create_job(
        db_path,
        req["jobId"],
        req["libraryId"],
        req["documentId"],
        req["revisionId"],
        req["startupAttempt"],
        req.get("stage", "queued"),
        req.get("totalChunks", 0),
        req.get("tokenEstimate", 0),
    )


def cmd_update_job_checkpoint(req: dict) -> dict:
    _ensure_path()
    from documents.jobs import update_job_checkpoint

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    return update_job_checkpoint(
        db_path,
        req["jobId"],
        req["expectedStartupAttempt"],
        req["completedChunks"],
        req["currentChunkIndex"],
        req["tokensUsed"],
        req.get("checkpointJson"),
        req.get("stage"),
    )


def cmd_finish_job(req: dict) -> dict:
    _ensure_path()
    from documents.jobs import finish_job

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    return finish_job(
        db_path,
        req["jobId"],
        req["expectedStartupAttempt"],
        req.get("status", "completed"),
        req.get("error"),
    )


def cmd_mark_job_uncertain(req: dict) -> dict:
    _ensure_path()
    from documents.jobs import mark_job_uncertain

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    return mark_job_uncertain(
        db_path,
        req["jobId"],
        req.get("reason", "uncertain paid request response"),
    )


def cmd_cancel_job(req: dict) -> dict:
    _ensure_path()
    from documents.jobs import cancel_job

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    return cancel_job(db_path, req["jobId"])


def cmd_get_job(req: dict) -> dict:
    _ensure_path()
    from documents.jobs import get_job

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    job = get_job(db_path, req["jobId"])
    return {"ok": True, "job": job}


def cmd_list_jobs(req: dict) -> dict:
    _ensure_path()
    from documents.jobs import list_jobs

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    jobs = list_jobs(db_path, req["libraryId"])
    return {"ok": True, "jobs": jobs}


def cmd_convert_document(req: dict) -> dict:
    _ensure_path()
    from documents.convert import convert_file

    path = req.get("path")
    max_bytes = req.get("maxOutputBytes", 50 * 1024 * 1024)
    res = convert_file(path, max_bytes)
    return {"ok": True, **res}


def cmd_create_chunks(req: dict) -> dict:
    _ensure_path()
    from documents.chunks import create_chunks_from_blocks

    doc_id = req["documentId"]
    rev_id = req["revisionId"]
    blocks = req.get("blocks")
    full_text = req.get("fullText", "")
    max_chars = req.get("maxChunkChars", 1500)
    overlap = req.get("overlapChars", 200)

    manifest = create_chunks_from_blocks(doc_id, rev_id, blocks, full_text, max_chars, overlap)
    return {"ok": True, **manifest}


def cmd_verify_chunks(req: dict) -> dict:
    _ensure_path()
    from documents.chunks import verify_chunk_coverage

    full_text = req.get("fullText", "")
    chunks = req.get("chunks", [])
    res = verify_chunk_coverage(full_text, chunks)
    return {
        "ok": True,
        "valid": res["ok"],
        "coveredChars": res["coveredChars"],
        "totalChars": res["totalChars"],
        "errors": res["errors"],
    }


def cmd_calculate_budget(req: dict) -> dict:
    _ensure_path()
    from documents.token_budget import calculate_manifest_budget

    chunks = req.get("chunks", [])
    policy = req.get("policy", "byte-fallback")
    approved = req.get("approvedBudget")

    try:
        budget = calculate_manifest_budget(chunks, policy=policy, approved_budget=approved)
        return {"ok": True, **budget}
    except ValueError as exc:
        return {"ok": False, "error": str(exc), "code": "unknown-policy"}


def cmd_enrich_chunks(req: dict) -> dict:
    _ensure_path()
    from documents.enrich import enrich_document_chunks

    vault = Path(req["vault"])
    lib_id = req["libraryId"]
    job_id = req["jobId"]
    doc_id = req["documentId"]
    rev_id = req["revisionId"]
    chunks = req.get("chunks", [])
    attempt = req["expectedStartupAttempt"]
    budget = req.get("maxTokensBudget")

    res = enrich_document_chunks(
        vault, lib_id, job_id, doc_id, rev_id, chunks, attempt, budget
    )
    return res


def cmd_migrate_library(req: dict) -> dict:
    _ensure_path()
    from documents.migrate import migrate_legacy_library

    vault = Path(req["vault"])
    library_id = req["libraryId"]
    from documents.commit_lock import commit_lock
    with commit_lock(vault):
        return migrate_legacy_library(vault, library_id)


def cmd_cancel_library_jobs(req: dict) -> dict:
    _ensure_path()
    from documents.jobs import cancel_all_library_jobs

    vault = Path(req["vault"])
    db_path = vault / ".octopus-kb" / "documents.sqlite"
    return cancel_all_library_jobs(db_path, req["libraryId"])


def cmd_passage_read(req: dict) -> dict:
    _ensure_path()
    from documents.search import read_passage
    return read_passage(Path(req['vault']), req['passageId'], req.get('cursor'))


def cmd_record_conversion(req: dict) -> dict:
    _ensure_path()
    from documents.pipeline import record_conversion
    return record_conversion(req)


def cmd_document_location(req: dict) -> dict:
    _ensure_path()
    from documents.pipeline import document_location
    return document_location(req)


def cmd_plan_document(req: dict) -> dict:
    _ensure_path()
    from documents.pipeline import plan_document
    return plan_document(req)


def cmd_execute_document(req: dict) -> dict:
    _ensure_path()
    from documents.pipeline import execute_document
    return execute_document(req)


def cmd_document_status(req: dict) -> dict:
    _ensure_path()
    from documents.pipeline import document_status
    return document_status(req)


def cmd_document_action(req: dict) -> dict:
    _ensure_path()
    from documents.pipeline import document_action
    return document_action(req)


def cmd_delete_document(req: dict) -> dict:
    _ensure_path()
    from documents.pipeline import delete_document
    return delete_document(req)


COMMANDS = {
    "passage-read": cmd_passage_read,
    "record-conversion": cmd_record_conversion,
    "document-location": cmd_document_location,
    "plan-document": cmd_plan_document,
    "execute-document": cmd_execute_document,
    "document-status": cmd_document_status,
    "document-action": cmd_document_action,
    "delete-document": cmd_delete_document,
    "self-test": cmd_self_test,
    "bootstrap": cmd_bootstrap,
    "recover": cmd_recover,
    "ingest-file": cmd_ingest_file,
    "convert-file": cmd_convert_file,
    "convert-document": cmd_convert_document,
    "create-chunks": cmd_create_chunks,
    "verify-chunks": cmd_verify_chunks,
    "calculate-budget": cmd_calculate_budget,
    "enrich-chunks": cmd_enrich_chunks,
    "migrate-library": cmd_migrate_library,
    "cancel-library-jobs": cmd_cancel_library_jobs,
    "propose": cmd_propose,
    "validate-apply": cmd_validate_apply,
    "retrieve-bundle": cmd_retrieve_bundle,
    "lookup": cmd_lookup,
    "inbox-list": cmd_inbox_list,
    "passage-search": cmd_passage_search,
    "index-vault": cmd_index_vault,
    "runtime-check": cmd_runtime_check,
    "register-source-revision": cmd_register_source_revision,
    "get-document": cmd_get_document,
    "list-documents": cmd_list_documents,
    "get-source-revision": cmd_get_source_revision,
    "verify-source-integrity": cmd_verify_source_integrity,
    "get-startup-attempt": cmd_get_startup_attempt,
    "increment-startup-attempt": cmd_increment_startup_attempt,
    "create-job": cmd_create_job,
    "update-job-checkpoint": cmd_update_job_checkpoint,
    "finish-job": cmd_finish_job,
    "mark-job-uncertain": cmd_mark_job_uncertain,
    "cancel-job": cmd_cancel_job,
    "get-job": cmd_get_job,
    "list-jobs": cmd_list_jobs,
}


def main() -> int:
    # Node encodes this process channel as UTF-8, independently of OS locale.
    # StringIO callers already supply decoded text and do not expose reconfigure.
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if isinstance(stream, io.TextIOWrapper):
            stream.reconfigure(encoding="utf-8")
    raw = sys.stdin.read()
    try:
        req = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError as exc:
        json.dump({"ok": False, "error": f"invalid json: {exc}"}, sys.stdout, ensure_ascii=False)
        sys.stdout.write("\n")
        return 2
    command = req.get("command") or req.get("cmd")
    handler = COMMANDS.get(command)
    if handler is None:
        json.dump({"ok": False, "error": f"unknown command: {command}"}, sys.stdout, ensure_ascii=False)
        sys.stdout.write("\n")
        return 2
    try:
        result = handler(req)
    except Exception as exc:  # noqa: BLE001 — sidecar boundary
        traceback.print_exc(file=sys.stderr)
        json.dump({"ok": False, "error": str(exc)}, sys.stdout, ensure_ascii=False)
        sys.stdout.write("\n")
        return 1
    if "ok" not in result:
        result = {"ok": True, **result}

    result_path = req.get("resultPath") or req.get("result_file")
    if result_path and result.get("ok"):
        p = Path(result_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        content_bytes = json.dumps(result, ensure_ascii=False).encode("utf-8")
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as output:
            output.write(content_bytes)
            output.flush()
            os.fsync(output.fileno())
        envelope = {
            "ok": True,
            "protocol": "file-result-v1",
            "resultPath": str(p),
            "byteLength": len(content_bytes),
            "sha256": hashlib.sha256(content_bytes).hexdigest(),
        }
        json.dump(envelope, sys.stdout, ensure_ascii=False)
        sys.stdout.write("\n")
        return 0

    json.dump(result, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0 if result.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
