#!/usr/bin/env python3
"""Record machine-readable evidence for a complete, trusted quality run.

The evidence is uploaded by the aggregate `checks` job in ci.yml and later
consumed by the release preflight only when the tested source tree and the
trusted workflow definition both match the release target.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
from pathlib import Path

EVIDENCE_SCHEMA_VERSION = 1
QUALITY_WORKFLOW_PATH = '.github/workflows/ci.yml'
QUALITY_ACTIONS_DIR = '.github/actions'
QUALITY_EVIDENCE_SCRIPT = 'scripts/quality_evidence.py'
EVIDENCE_ARTIFACT_NAME = 'quality-evidence'
EVIDENCE_FILE_NAME = 'quality-evidence.json'
REQUIRED_QUALITY_JOBS = ('static', 'browser', 'browser_real')
COMMIT_PATTERN = re.compile(r'^[0-9a-f]{40}$')
ZERO_SHA = '0' * 40


class EvidenceError(RuntimeError):
    """Quality evidence cannot be produced for this run."""


def workflow_definition_sha(blobs: dict[str, str]) -> str:
    digest = hashlib.sha256()
    for path in sorted(blobs):
        digest.update(f'{path}\0{blobs[path]}\n'.encode('utf-8'))
    return 'sha256:' + digest.hexdigest()


def compute_trusted_workflow(
    *,
    event: str,
    workflow_path: str,
    head_workflow_definition: str | None,
    base_sha: str | None,
    base_workflow_definition: str | None,
) -> bool:
    if event not in ('pull_request', 'push'):
        return False
    if workflow_path != QUALITY_WORKFLOW_PATH:
        return False
    if not base_sha or not COMMIT_PATTERN.fullmatch(base_sha) or base_sha == ZERO_SHA:
        return False
    if not head_workflow_definition or not base_workflow_definition:
        return False
    return head_workflow_definition == base_workflow_definition


def compute_same_repo(
    *, event: str, repository: str, pull_request_head_repo: str | None
) -> bool:
    if event == 'push':
        return True
    if event == 'pull_request':
        return bool(pull_request_head_repo) and pull_request_head_repo == repository
    return False


def build_evidence(
    *,
    repository: str,
    event: str,
    workflow_path: str,
    workflow_blob_sha: str,
    workflow_definition_sha: str,
    tested_commit_sha: str,
    tested_tree_sha: str,
    base_sha: str | None,
    base_workflow_blob_sha: str | None,
    base_workflow_definition_sha: str | None,
    pull_request_head_repo: str | None,
    checks: dict[str, str],
    run_id: str,
    run_attempt: str,
    pr_number: str | None,
    node_version: str,
    package_manager: str | None,
) -> dict:
    expected_checks = set(REQUIRED_QUALITY_JOBS)
    if set(checks) != expected_checks or any(
        checks[job] != 'success' for job in REQUIRED_QUALITY_JOBS
    ):
        raise EvidenceError(
            'not every required quality job succeeded: '
            + ', '.join(f'{job}={checks.get(job)!r}' for job in REQUIRED_QUALITY_JOBS)
        )
    if not COMMIT_PATTERN.fullmatch(tested_commit_sha):
        raise EvidenceError(f'invalid tested commit: {tested_commit_sha!r}')
    if not COMMIT_PATTERN.fullmatch(tested_tree_sha):
        raise EvidenceError(f'invalid tested tree: {tested_tree_sha!r}')
    if not run_id.isdigit() or not run_attempt.isdigit():
        raise EvidenceError('run id and attempt must be numeric')
    trusted = compute_trusted_workflow(
        event=event,
        workflow_path=workflow_path,
        head_workflow_definition=workflow_definition_sha,
        base_sha=base_sha,
        base_workflow_definition=base_workflow_definition_sha,
    )
    same_repo = compute_same_repo(
        event=event,
        repository=repository,
        pull_request_head_repo=pull_request_head_repo,
    )
    return {
        'schemaVersion': EVIDENCE_SCHEMA_VERSION,
        'repository': repository,
        'workflowPath': workflow_path,
        'workflowBlobSha': workflow_blob_sha,
        'workflowDefinitionSha': workflow_definition_sha,
        'testedCommitSha': tested_commit_sha,
        'testedTreeSha': tested_tree_sha,
        'baseSha': base_sha or None,
        'baseWorkflowBlobSha': base_workflow_blob_sha or None,
        'baseWorkflowDefinitionSha': base_workflow_definition_sha or None,
        'trustedWorkflow': trusted,
        'sameRepo': same_repo,
        'event': event,
        'runId': int(run_id),
        'runAttempt': int(run_attempt),
        'prNumber': int(pr_number) if pr_number and pr_number.isdigit() else None,
        'checks': {job: checks[job] for job in REQUIRED_QUALITY_JOBS},
        'fullSuite': True,
        'nodeVersion': node_version,
        'packageManager': package_manager,
    }


def _git(args: list[str]) -> str | None:
    try:
        result = subprocess.run(
            ['git', *args],
            check=True,
            capture_output=True,
            text=True,
            timeout=60,
        )
    except (subprocess.SubprocessError, OSError):
        return None
    return result.stdout.strip()


def compute_workflow_definition(
    rev: str, workflow_path: str = QUALITY_WORKFLOW_PATH
) -> tuple[str | None, str | None]:
    """Return (workflow blob sha, digest of workflow + local actions + evidence script)."""
    workflow_blob = _git(['rev-parse', f'{rev}:{workflow_path}'])
    if not workflow_blob or not COMMIT_PATTERN.fullmatch(workflow_blob):
        return None, None
    paths = {workflow_path}
    actions = _git(['ls-tree', '-r', '--name-only', rev, QUALITY_ACTIONS_DIR])
    if actions:
        paths.update(line for line in actions.splitlines() if line)
    if _git(['cat-file', '-e', f'{rev}:{QUALITY_EVIDENCE_SCRIPT}']) is not None:
        paths.add(QUALITY_EVIDENCE_SCRIPT)
    blobs: dict[str, str] = {}
    for path in sorted(paths):
        blob = _git(['rev-parse', f'{rev}:{path}'])
        if not blob or not COMMIT_PATTERN.fullmatch(blob):
            return workflow_blob, None
        blobs[path] = blob
    return workflow_blob, workflow_definition_sha(blobs)


def _node_version() -> str:
    try:
        result = subprocess.run(
            ['node', '--version'], check=True, capture_output=True, text=True, timeout=30
        )
        return result.stdout.strip()
    except (subprocess.SubprocessError, OSError):
        return 'unknown'


def _package_manager() -> str | None:
    try:
        package = json.loads(Path('package.json').read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    value = package.get('packageManager')
    return value if isinstance(value, str) else None


def collect_evidence(env: dict[str, str], *, workflow_path: str) -> dict:
    repository = env.get('GITHUB_REPOSITORY', '').strip()
    sha = env.get('GITHUB_SHA', '').strip()
    event = env.get('GITHUB_EVENT_NAME', '').strip()
    run_id = env.get('GITHUB_RUN_ID', '').strip()
    run_attempt = env.get('GITHUB_RUN_ATTEMPT', '').strip()
    base_sha = env.get('BASE_SHA', '').strip() or None
    pull_request_head_repo = env.get('PR_HEAD_REPO', '').strip() or None
    pr_number = env.get('PR_NUMBER', '').strip() or None
    checks = {
        'static': env.get('STATIC_RESULT', '').strip(),
        'browser': env.get('BROWSER_RESULT', '').strip(),
        'browser_real': env.get('BROWSER_REAL_RESULT', '').strip(),
    }
    if not repository or '/' not in repository:
        raise EvidenceError('GITHUB_REPOSITORY is required')
    if not COMMIT_PATTERN.fullmatch(sha):
        raise EvidenceError('GITHUB_SHA is required')
    head_commit = _git(['rev-parse', 'HEAD'])
    head_tree = _git(['rev-parse', 'HEAD^{tree}'])
    if head_commit != sha:
        raise EvidenceError(
            f'checked-out commit {head_commit!r} does not match GITHUB_SHA {sha!r}'
        )
    if not head_tree or not COMMIT_PATTERN.fullmatch(head_tree):
        raise EvidenceError('cannot resolve tested source tree')
    workflow_blob, workflow_definition = compute_workflow_definition('HEAD', workflow_path)
    if not workflow_blob or not workflow_definition:
        raise EvidenceError(f'cannot resolve workflow definition at {workflow_path}')
    base_blob = None
    base_definition = None
    if base_sha and COMMIT_PATTERN.fullmatch(base_sha) and base_sha != ZERO_SHA:
        base_blob, base_definition = compute_workflow_definition(base_sha, workflow_path)
    return build_evidence(
        repository=repository,
        event=event,
        workflow_path=workflow_path,
        workflow_blob_sha=workflow_blob,
        workflow_definition_sha=workflow_definition,
        tested_commit_sha=head_commit,
        tested_tree_sha=head_tree,
        base_sha=base_sha,
        base_workflow_blob_sha=base_blob,
        base_workflow_definition_sha=base_definition,
        pull_request_head_repo=pull_request_head_repo,
        checks=checks,
        run_id=run_id,
        run_attempt=run_attempt,
        pr_number=pr_number,
        node_version=_node_version(),
        package_manager=_package_manager(),
    )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', default=EVIDENCE_FILE_NAME)
    parser.add_argument('--workflow-path', default=QUALITY_WORKFLOW_PATH)
    args = parser.parse_args()
    try:
        evidence = collect_evidence(os.environ, workflow_path=args.workflow_path)
    except Exception as error:  # noqa: BLE001 - release evidence must fail closed
        print(f'FAIL: cannot record quality evidence: {error}', file=sys.stderr)
        return 1
    output = Path(args.output)
    output.write_text(
        json.dumps(evidence, ensure_ascii=False, indent=2, sort_keys=True) + '\n',
        encoding='utf-8',
    )
    print(
        'Recorded quality evidence: '
        f"tree={evidence['testedTreeSha']} "
        f"trustedWorkflow={str(evidence['trustedWorkflow']).lower()} "
        f"sameRepo={str(evidence['sameRepo']).lower()} "
        f"event={evidence['event']}"
    )
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
