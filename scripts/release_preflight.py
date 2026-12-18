#!/usr/bin/env python3
"""Release preflight: validate inputs/ref and find reusable quality evidence.

If no complete, trusted quality run exists for the exact target source tree,
the caller must run the full fallback quality suite instead of skipping tests.
"""
from __future__ import annotations

import io
import json
import os
import re
import subprocess
import sys
import zipfile
from dataclasses import dataclass

from quality_evidence import (
    COMMIT_PATTERN,
    EVIDENCE_ARTIFACT_NAME,
    EVIDENCE_FILE_NAME,
    EVIDENCE_SCHEMA_VERSION,
    QUALITY_WORKFLOW_PATH,
    REQUIRED_QUALITY_JOBS,
    ZERO_SHA,
    compute_workflow_definition,
)
from release_support import (
    GitHubClient,
    ReleaseInputError,
    append_github_output,
    release_tag,
    validate_release_inputs,
)


class PreflightError(RuntimeError):
    """The release cannot proceed safely."""


@dataclass
class EvidenceMatch:
    run_id: int
    run_attempt: int
    artifact_id: int
    run_url: str
    tested_tree_sha: str


def _git(args: list[str]) -> str:
    try:
        result = subprocess.run(
            ['git', *args], check=True, capture_output=True, text=True, timeout=60
        )
    except (subprocess.SubprocessError, OSError) as error:
        raise PreflightError(f'git {" ".join(args)} failed: {error}') from error
    return result.stdout.strip()


def target_identity(expected_sha: str) -> tuple[str, str, str]:
    head = _git(['rev-parse', 'HEAD'])
    if head != expected_sha:
        raise PreflightError(
            f'checked-out commit {head!r} does not match GITHUB_SHA {expected_sha!r}'
        )
    tree = _git(['rev-parse', 'HEAD^{tree}'])
    workflow_blob, workflow_definition = compute_workflow_definition('HEAD')
    if (
        not COMMIT_PATTERN.fullmatch(tree)
        or not COMMIT_PATTERN.fullmatch(workflow_blob or '')
        or not workflow_definition
    ):
        raise PreflightError('cannot resolve target source tree or workflow definition')
    return tree, workflow_blob, workflow_definition


def check_target_ref(github: GitHubClient, ref: str, sha: str) -> None:
    if ref != 'refs/heads/master':
        raise PreflightError(
            f'发布只能从 master 分支触发，实际 ref: {ref!r}'
        )
    master_ref = github.get_git_ref('heads/master')
    if not isinstance(master_ref, dict):
        raise PreflightError('无法确认 master 分支顶端提交')
    master_sha = (master_ref.get('object') or {}).get('sha')
    if master_sha != sha:
        raise PreflightError(
            f'发布提交 {sha} 不是当前 master 顶端 {master_sha}；请基于最新 master 重新触发。'
        )


def assert_version_unused(github: GitHubClient, tag: str) -> None:
    try:
        tag_ref = github.get_git_ref(f'tags/{tag}')
    except Exception as error:  # noqa: BLE001 - absence checks must fail closed
        raise PreflightError(f'无法确认标签 {tag} 是否不存在: {error}') from error
    if tag_ref is not None:
        raise PreflightError(f'Git 标签 {tag} 已存在；版本不可变，请使用新版本号。')
    try:
        release = github.get_release_by_tag(tag)
    except Exception as error:  # noqa: BLE001
        raise PreflightError(f'无法确认 Release {tag} 是否不存在: {error}') from error
    if release is not None:
        raise PreflightError(f'Release {tag} 已存在；版本不可变，请使用新版本号。')
    try:
        releases = github.list_releases()
    except Exception as error:  # noqa: BLE001
        raise PreflightError(f'无法读取 Release 列表以确认版本未被占用: {error}') from error
    if any(item.get('tag_name') == tag for item in releases):
        raise PreflightError(
            f'已存在同标签 Release（可能是草稿）{tag}；版本不可变，请使用新版本号或恢复原 run。'
        )


def _load_evidence_zip(content: bytes) -> dict:
    with zipfile.ZipFile(io.BytesIO(content)) as archive:
        names = [
            name
            for name in archive.namelist()
            if name.rsplit('/', 1)[-1] == EVIDENCE_FILE_NAME
        ]
        if len(names) != 1:
            raise ValueError(f'expected one {EVIDENCE_FILE_NAME}, found {len(names)}')
        parsed = json.loads(archive.read(names[0]).decode('utf-8'))
    if not isinstance(parsed, dict):
        raise ValueError('quality evidence is not a JSON object')
    return parsed


def evidence_failure_reason(
    evidence: dict,
    *,
    repository: str,
    target_tree_sha: str,
    target_workflow_blob_sha: str,
    target_workflow_definition_sha: str,
    run: dict,
) -> str | None:
    if evidence.get('schemaVersion') != EVIDENCE_SCHEMA_VERSION:
        return 'evidence schemaVersion mismatch'
    if evidence.get('repository') != repository:
        return 'evidence repository mismatch'
    if evidence.get('workflowPath') != QUALITY_WORKFLOW_PATH:
        return 'evidence workflow path mismatch'
    if evidence.get('workflowBlobSha') != target_workflow_blob_sha:
        return 'quality workflow file differs from release tree'
    if evidence.get('workflowDefinitionSha') != target_workflow_definition_sha:
        return 'quality workflow definition (workflow/actions/evidence script) differs from release tree'
    if evidence.get('testedTreeSha') != target_tree_sha:
        return 'quality run tested a different source tree'
    if evidence.get('trustedWorkflow') is not True:
        return 'quality workflow is not a trusted unchanged workflow'
    if evidence.get('sameRepo') is not True:
        return 'quality run is not from a same-repository change'
    if evidence.get('event') not in ('pull_request', 'push'):
        return 'quality run event is not reusable'
    if evidence.get('event') != run.get('event'):
        return 'quality run event does not match run metadata'
    if str(evidence.get('runId')) != str(run.get('id')):
        return 'quality run id mismatch'
    if str(evidence.get('runAttempt')) != str(run.get('run_attempt')):
        return 'quality run attempt mismatch'
    if evidence.get('fullSuite') is not True:
        return 'quality run did not execute the full suite'
    checks = evidence.get('checks')
    if not isinstance(checks, dict) or set(checks) != set(REQUIRED_QUALITY_JOBS):
        return 'quality job set mismatch'
    if any(checks.get(job) != 'success' for job in REQUIRED_QUALITY_JOBS):
        return 'not every required quality job succeeded'
    base_sha = evidence.get('baseSha')
    if (
        not isinstance(base_sha, str)
        or not COMMIT_PATTERN.fullmatch(base_sha)
        or base_sha == ZERO_SHA
    ):
        return 'evidence has no valid base commit'
    if evidence.get('baseWorkflowBlobSha') != evidence.get('workflowBlobSha'):
        return 'workflow file changed relative to base commit'
    if evidence.get('baseWorkflowDefinitionSha') != evidence.get('workflowDefinitionSha'):
        return 'workflow definition changed relative to base commit'
    return None


def find_reusable_evidence(
    github: GitHubClient,
    *,
    repository: str,
    target_tree_sha: str,
    target_workflow_blob_sha: str,
    target_workflow_definition_sha: str,
    max_runs: int = 60,
) -> EvidenceMatch | None:
    runs: list[dict] = []
    for event in ('pull_request', 'push'):
        runs.extend(github.list_workflow_runs('ci.yml', event))
    runs.sort(
        key=lambda run: run.get('updated_at') or run.get('created_at') or '',
        reverse=True,
    )
    examined = 0
    for run in runs:
        if run.get('path') != QUALITY_WORKFLOW_PATH:
            continue
        if run.get('event') not in ('pull_request', 'push'):
            continue
        if run.get('status') != 'completed' or run.get('conclusion') != 'success':
            continue
        head_repository = run.get('head_repository') or {}
        if head_repository.get('full_name') != repository:
            continue
        examined += 1
        if examined > max_runs:
            break
        for artifact in github.list_run_artifacts(int(run['id'])):
            if artifact.get('name') != EVIDENCE_ARTIFACT_NAME or artifact.get('expired'):
                continue
            content = github.download_artifact_zip(int(artifact['id']))
            if content is None:
                continue
            try:
                evidence = _load_evidence_zip(content)
            except (ValueError, KeyError, zipfile.BadZipFile, UnicodeDecodeError):
                continue
            if (
                evidence_failure_reason(
                    evidence,
                    repository=repository,
                    target_tree_sha=target_tree_sha,
                    target_workflow_blob_sha=target_workflow_blob_sha,
                    target_workflow_definition_sha=target_workflow_definition_sha,
                    run=run,
                )
                is None
            ):
                return EvidenceMatch(
                    run_id=int(run['id']),
                    run_attempt=int(run['run_attempt']),
                    artifact_id=int(artifact['id']),
                    run_url=str(run.get('html_url') or ''),
                    tested_tree_sha=str(evidence['testedTreeSha']),
                )
    return None


def _write_summary(lines: list[str]) -> None:
    path = os.environ.get('GITHUB_STEP_SUMMARY')
    if not path:
        return
    with open(path, 'a', encoding='utf-8') as handle:
        handle.write('\n'.join(lines) + '\n')


def main() -> int:
    env = os.environ
    repository = env.get('GITHUB_REPOSITORY', '').strip()
    ref = env.get('GITHUB_REF', '').strip()
    sha = env.get('GITHUB_SHA', '').strip()
    token = (env.get('GH_TOKEN') or env.get('GITHUB_TOKEN') or '').strip()
    try:
        version, release_type, changes = validate_release_inputs(
            env.get('RELEASE_VERSION', ''),
            env.get('RELEASE_TYPE', ''),
            env.get('RELEASE_CHANGES', ''),
        )
        if not repository or '/' not in repository:
            raise PreflightError('GITHUB_REPOSITORY is required')
        if not COMMIT_PATTERN.fullmatch(sha):
            raise PreflightError('GITHUB_SHA is required')
        if not token:
            raise PreflightError('GH_TOKEN is required')
        target_tree, target_workflow_blob, target_workflow_definition = target_identity(sha)
        github = GitHubClient(repository, token)
        check_target_ref(github, ref, sha)
        assert_version_unused(github, release_tag(version))
        match = None
        try:
            match = find_reusable_evidence(
                github,
                repository=repository,
                target_tree_sha=target_tree,
                target_workflow_blob_sha=target_workflow_blob,
                target_workflow_definition_sha=target_workflow_definition,
            )
        except Exception as error:  # noqa: BLE001 - unavailable evidence means full retest
            print(
                f'Not reusing quality evidence because it could not be verified: {error}',
                file=sys.stderr,
            )
        append_github_output(
            {
                'reuse': 'true' if match else 'false',
                'quality-run-id': match.run_id if match else '',
                'quality-artifact-id': match.artifact_id if match else '',
                'quality-tree-sha': match.tested_tree_sha if match else '',
                'target-tree-sha': target_tree,
            }
        )
        if match:
            print(
                'Reusing complete quality evidence for the same source tree and trusted '
                f'workflow: run={match.run_id} attempt={match.run_attempt} '
                f'artifact={match.artifact_id} tree={match.tested_tree_sha} {match.run_url}'
            )
            _write_summary(
                [
                    '### 发布前检查',
                    '',
                    f'- 复用质量证据：run {match.run_id} / attempt {match.run_attempt}',
                    f'- 源码树：`{match.tested_tree_sha}`',
                    f'- 发布：{version}（{release_type}）',
                ]
            )
        else:
            print(
                'No reusable complete quality evidence found for this exact source tree and '
                'trusted workflow; the full quality suite will run in this release run.'
            )
            _write_summary(
                [
                    '### 发布前检查',
                    '',
                    '- 未找到同源码树、同可信 workflow 的完整质量证据，将在发布工作流内补跑完整质量检查。',
                    f'- 源码树：`{target_tree}`',
                    f'- 发布：{version}（{release_type}）',
                ]
            )
        return 0
    except (ReleaseInputError, PreflightError) as error:
        print(f'FAIL: {error}', file=sys.stderr)
        return 1
    except Exception as error:  # noqa: BLE001 - preflight must fail closed
        print(f'FAIL: release preflight crashed: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
