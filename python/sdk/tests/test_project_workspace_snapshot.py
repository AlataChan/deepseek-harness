"""Project the six new P0 SessionEventMap events and ordered KB retrieval through the real Python SDK."""
from __future__ import annotations

import json
import re
import shutil
from pathlib import Path

import pytest

from deepseek_harness import DeepSeekHarness

ROOT = Path(__file__).resolve().parents[3]
CLI = ROOT / 'apps' / 'cli' / 'lib' / 'bin.js'
SCENARIO = ROOT / 'snapshots' / 'sdk' / 'project-workspace-events'

P0_EVENT_TYPES = {
    'project/session-bound',
    'project/mentions',
    'ask-knowledge/binding-appended',
    'ask-knowledge/bindings-reordered',
    'ask-knowledge/binding-removed',
    'permission/scoped-grants',
}


def _strip_external_data(text: str) -> str:
    match = re.match(r'^<external-data>\n([\s\S]*)\n</external-data>$', text.strip())
    return match.group(1) if match is not None else text


@pytest.mark.skipif(not CLI.exists(), reason='requires the built dsh profile runtime')
def test_project_workspace_events_snapshot(tmp_path: Path) -> None:
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    shutil.copy2(SCENARIO / 'workspace' / 'brief.md', workspace / 'brief.md')

    # Materialize the replay patch with a file:// URI to the built llm-replay
    # test-support package (which is intentionally outside apps/cli dependencies).
    replay_pkg = (ROOT / 'packages' / 'test-support' / 'llm-replay' / 'lib' / 'index.js').as_uri()
    replay_patch = tmp_path / 'cordis.snapshot.yml'
    replay_patch.write_text(
        (SCENARIO / 'cordis.snapshot.yml')
        .read_text(encoding='utf-8')
        .replace("'@deepseek-ai/dsh-llm-replay'", f"'{replay_pkg}'"),
        encoding='utf-8',
    )

    with DeepSeekHarness(
        dsh_bin=str(CLI),
        dsh_home=str(tmp_path / 'home'),
        cwd=str(workspace),
        profile='sdk',
        patches=(
            str(SCENARIO / 'cordis.yml'),
            str(replay_patch),
        ),
        provider='deepseek-official',
        model='deepseek-v4-flash',
        env={
            'DSH_TELEMETRY_DISABLED': '1',
            'DSH_SNAPSHOT': 'replay',
            'DSH_SNAPSHOT_PROVIDER': 'deepseek-official',
            'DSH_SNAPSHOT_MODEL': 'deepseek-v4-flash',
            'DSH_SNAPSHOT_FILE': str(SCENARIO / 'session.v4.jsonl'),
            'DSH_SNAPSHOT_OVERRIDE': str(SCENARIO / 'replay.override.json'),
        },
    ) as harness:
        result = harness.run(
            'Retrieve ordered Policy knowledge, create Shared Milestone, '
            'verify stale revision rejection, query the shared plan board, then reply DONE.'
        )

    streamed_p0 = [event for event in result.events if event['type'] in P0_EVENT_TYPES]
    removed = next(e for e in streamed_p0 if e['type'] == 'ask-knowledge/binding-removed')
    scoped = next(e for e in streamed_p0 if e['type'] == 'permission/scoped-grants')
    mentions = next(e for e in streamed_p0 if e['type'] == 'project/mentions')

    session_logs = sorted((tmp_path / 'home' / 'sessions').rglob('*.jsonl'))
    assert len(session_logs) == 1
    persisted_records = [
        json.loads(line)
        for line in session_logs[0].read_text(encoding='utf-8').splitlines()
        if line.strip()
    ]
    persisted_p0 = [r['type'] for r in persisted_records if r.get('type') in P0_EVENT_TYPES]

    tool_results = [
        e for e in result.events
        if e['type'] == 'tool/result' and isinstance(e.get('data'), dict)
    ]
    kb_result = next(
        json.loads(_strip_external_data(e['data']['message']['content'][0]['text']))
        for e in tool_results
        if e['data']['message']['toolCallId'] == 'call_kb_retrieve'
    )
    conflict_result = next(
        e['data']['message']
        for e in tool_results
        if e['data']['message']['toolCallId'] == 'call_plan_conflict'
    )
    plan_result = next(
        json.loads(e['data']['message']['content'][0]['text'])
        for e in tool_results
        if e['data']['message']['toolCallId'] == 'call_plan_query'
    )

    actual = {
        'final_response': result.final_response,
        'finish_reason': result.finish_reason,
        'persisted_p0_event_types': persisted_p0,
        'streamed_p0_event_types': [e['type'] for e in streamed_p0],
        'final_library_order': [b['libraryId'] for b in removed['data']['bindings']],
        'retrieved_libraries': [item['libraryId'] for item in kb_result['items']],
        'scoped_grant_capabilities': scoped['data']['grants'][0]['capabilities'],
        'mention_tokens': [m['canonicalToken'] for m in mentions['data']['mentions']],
        'conflict_is_error': conflict_result['isError'],
        'conflict_text': conflict_result['content'][0]['text'],
        'shared_plan_titles': [card['title'] for card in plan_result['cards']],
    }
    expected = Path(__file__).with_name('expected') / 'project-workspace-events.json'
    assert actual == json.loads(expected.read_text(encoding='utf-8'))
