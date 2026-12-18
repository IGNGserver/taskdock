#!/usr/bin/env python3
from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import quality_evidence as qe  # noqa: E402
import release_preflight as preflight  # noqa: E402
from release_support import ReleaseInputError, release_body, validate_release_inputs  # noqa: E402

REPO = 'IGNGserver/taskdock'
TREE = 'd' * 40
WORKFLOW = 'b' * 40
DEFINITION = 'sha256:' + '7' * 64
SHA = 'c' * 40
BASE = 'a' * 40


class FakeGitHub:
    def __init__(self):
        self.git_refs = {'heads/master': {'object': {'sha': SHA, 'type': 'commit'}}}
        self.releases = []
        self.runs = {'pull_request': [], 'push': []}
        self.artifacts = {}
        self.zips = {}

    def get_git_ref(self, ref):
        return self.git_refs.get(ref)

    def get_release_by_tag(self, tag):
        for release in self.releases:
            if release.get('tag_name') == tag:
                return release
        return None

    def list_releases(self):
        return list(self.releases)

    def list_workflow_runs(self, workflow_file, event):
        return list(self.runs.get(event, []))

    def list_run_artifacts(self, run_id):
        return list(self.artifacts.get(run_id, []))

    def download_artifact_zip(self, artifact_id):
        return self.zips.get(artifact_id)


def make_run(run_id=1, attempt=1, event='pull_request', updated='2026-12-17T23:00:00Z'):
    return {
        'id': run_id,
        'run_attempt': attempt,
        'event': event,
        'status': 'completed',
        'conclusion': 'success',
        'path': qe.QUALITY_WORKFLOW_PATH,
        'head_repository': {'full_name': REPO},
        'updated_at': updated,
        'html_url': f'https://github.com/{REPO}/actions/runs/{run_id}',
    }


def make_evidence(run, **overrides):
    values = dict(
        repository=REPO,
        event=run['event'],
        workflow_path=qe.QUALITY_WORKFLOW_PATH,
        workflow_blob_sha=WORKFLOW,
        workflow_definition_sha=DEFINITION,
        tested_commit_sha='e' * 40,
        tested_tree_sha=TREE,
        base_sha=BASE,
        base_workflow_blob_sha=WORKFLOW,
        base_workflow_definition_sha=DEFINITION,
        pull_request_head_repo=REPO,
        checks={job: 'success' for job in qe.REQUIRED_QUALITY_JOBS},
        run_id=str(run['id']),
        run_attempt=str(run['run_attempt']),
        pr_number='56',
        node_version='v24.18.0',
        package_manager='pnpm@11.18.0',
    )
    values.update(overrides)
    return qe.build_evidence(**values)


def zip_json(payload, files=None):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w') as archive:
        if files is None:
            archive.writestr(qe.EVIDENCE_FILE_NAME, json.dumps(payload))
        else:
            for name, content in files.items():
                archive.writestr(name, content)
    return buffer.getvalue()


class ReleasePreflightTest(unittest.TestCase):
    def test_release_inputs_and_body_preserve_contract(self):
        self.assertEqual(
            validate_release_inputs(' 2.0.0-rc.1 ', 'prerelease', ' 修复中文说明 '),
            ('2.0.0-rc.1', 'prerelease', '修复中文说明'),
        )
        self.assertEqual(
            validate_release_inputs('2.0.0', 'release', '正式版中文说明'),
            ('2.0.0', 'release', '正式版中文说明'),
        )
        invalid = [
            ('v2.0.0', 'release', '中文'),
            ('2.0.0', 'release', 'English only'),
            ('2.0.0', 'prerelease', '中文'),
            ('2.0.0-rc.1', 'release', '中文'),
            ('2.0.0-rc.1', 'other', '中文'),
            ('02.0.0', 'release', '中文'),
            ('2.0.0', 'release', '   '),
        ]
        for version, release_type, changes in invalid:
            with self.subTest(version=version, release_type=release_type, changes=changes):
                with self.assertRaises(ReleaseInputError):
                    validate_release_inputs(version, release_type, changes)
        body = release_body('更新说明', '2.0.0')
        self.assertIn('更新说明', body)
        self.assertIn('ghcr.io/igngserver/taskdock:2.0.0', body)
        self.assertIn('已签名 Android APK', body)

    def test_target_ref_requires_master_tip(self):
        github = FakeGitHub()
        preflight.check_target_ref(github, 'refs/heads/master', SHA)
        with self.assertRaises(preflight.PreflightError):
            preflight.check_target_ref(github, 'refs/heads/feature', SHA)
        with self.assertRaises(preflight.PreflightError):
            preflight.check_target_ref(github, 'refs/heads/master', 'f' * 40)
        github.git_refs = {}
        with self.assertRaises(preflight.PreflightError):
            preflight.check_target_ref(github, 'refs/heads/master', SHA)

    def test_version_absence_rejects_tag_release_or_draft(self):
        github = FakeGitHub()
        preflight.assert_version_unused(github, 'v2.0.0')
        github.git_refs['tags/v2.0.0'] = {'object': {'sha': SHA, 'type': 'commit'}}
        with self.assertRaises(preflight.PreflightError):
            preflight.assert_version_unused(github, 'v2.0.0')
        github = FakeGitHub()
        github.releases.append({'tag_name': 'v2.0.0', 'draft': True})
        with self.assertRaises(preflight.PreflightError):
            preflight.assert_version_unused(github, 'v2.0.0')
        github = FakeGitHub()
        github.releases.append({'tag_name': 'v2.0.0', 'draft': False})
        with self.assertRaises(preflight.PreflightError):
            preflight.assert_version_unused(github, 'v2.0.0')
        # Other versions do not block this release.
        preflight.assert_version_unused(github, 'v2.0.1')

    def _add_run(self, github, run, evidence=None, artifact_id=10, expired=False):
        github.runs[run['event']].append(run)
        github.artifacts[run['id']] = [
            {
                'id': artifact_id,
                'name': qe.EVIDENCE_ARTIFACT_NAME,
                'expired': expired,
            }
        ]
        if evidence is not None:
            github.zips[artifact_id] = zip_json(evidence)

    def test_finds_valid_evidence_for_exact_tree_trusted_workflow(self):
        github = FakeGitHub()
        run = make_run()
        evidence = make_evidence(run)
        self._add_run(github, run, evidence)
        match = preflight.find_reusable_evidence(
            github,
            repository=REPO,
            target_tree_sha=TREE,
            target_workflow_blob_sha=WORKFLOW,
            target_workflow_definition_sha=DEFINITION,
        )
        self.assertIsNotNone(match)
        self.assertEqual(match.run_id, run['id'])
        self.assertEqual(match.run_attempt, run['run_attempt'])
        self.assertEqual(match.artifact_id, 10)
        self.assertEqual(match.tested_tree_sha, TREE)

    def test_evidence_rejects_changed_tree_untrusted_workflow_failed_gate_and_fork(self):
        run = make_run()
        valid = make_evidence(run)
        cases = {
            'different tree': {**valid, 'testedTreeSha': 'f' * 40},
            'changed workflow': {**valid, 'workflowBlobSha': '1' * 40},
            'changed workflow definition': {
                **valid,
                'workflowDefinitionSha': 'sha256:' + '8' * 64,
            },
            'untrusted workflow': {**valid, 'trustedWorkflow': False},
            'fork': {**valid, 'sameRepo': False},
            'failed gate': {
                **valid,
                'checks': {**valid['checks'], 'browser_real': 'failure'},
            },
            'missing full suite': {**valid, 'fullSuite': False},
            'wrong run': {**valid, 'runId': 999},
            'wrong attempt': {**valid, 'runAttempt': 99},
            'workflow dispatch event': {**valid, 'event': 'workflow_dispatch'},
            'missing base': {**valid, 'baseSha': None},
            'changed base workflow': {**valid, 'baseWorkflowBlobSha': '2' * 40},
            'changed base workflow definition': {
                **valid,
                'baseWorkflowDefinitionSha': 'sha256:' + '8' * 64,
            },
        }
        for name, evidence in cases.items():
            with self.subTest(name=name):
                reason = preflight.evidence_failure_reason(
                    evidence,
                    repository=REPO,
                    target_tree_sha=TREE,
                    target_workflow_blob_sha=WORKFLOW,
                    target_workflow_definition_sha=DEFINITION,
                    run=run,
                )
                self.assertIsNotNone(reason)

    def test_unknown_diff_pure_metadata_or_failed_quality_falls_back(self):
        github = FakeGitHub()
        # No quality run at all (e.g. docs-only merge skipped path-filtered CI).
        self.assertIsNone(
            preflight.find_reusable_evidence(
                github,
                repository=REPO,
                target_tree_sha=TREE,
                target_workflow_blob_sha=WORKFLOW,
                target_workflow_definition_sha=DEFINITION,
            )
        )
        run = make_run()
        other_tree = make_evidence(run, tested_tree_sha='f' * 40)
        self._add_run(github, run, other_tree)
        self.assertIsNone(
            preflight.find_reusable_evidence(
                github,
                repository=REPO,
                target_tree_sha=TREE,
                target_workflow_blob_sha=WORKFLOW,
                target_workflow_definition_sha=DEFINITION,
            )
        )
        github = FakeGitHub()
        run = make_run()
        untrusted = make_evidence(
            run,
            base_sha='0' * 40,
            base_workflow_blob_sha=None,
            base_workflow_definition_sha=None,
        )
        self._add_run(github, run, untrusted)
        self.assertIsNone(
            preflight.find_reusable_evidence(
                github,
                repository=REPO,
                target_tree_sha=TREE,
                target_workflow_blob_sha=WORKFLOW,
                target_workflow_definition_sha=DEFINITION,
            )
        )

    def test_duplicate_runs_choose_valid_newest_and_skip_bad_artifact(self):
        github = FakeGitHub()
        older = make_run(run_id=1, attempt=1, updated='2026-12-17T22:00:00Z')
        newer_bad = make_run(run_id=2, attempt=1, updated='2026-12-17T23:00:00Z')
        newer_good = make_run(run_id=3, attempt=1, updated='2026-12-17T23:30:00Z')
        self._add_run(github, older, make_evidence(older), artifact_id=10)
        self._add_run(
            github,
            newer_bad,
            make_evidence(newer_bad, tested_tree_sha='f' * 40),
            artifact_id=11,
        )
        self._add_run(github, newer_good, make_evidence(newer_good), artifact_id=12)
        match = preflight.find_reusable_evidence(
            github,
            repository=REPO,
            target_tree_sha=TREE,
            target_workflow_blob_sha=WORKFLOW,
            target_workflow_definition_sha=DEFINITION,
        )
        self.assertIsNotNone(match)
        self.assertEqual(match.run_id, 3)
        self.assertEqual(match.artifact_id, 12)

        # If the newest artifact cannot be downloaded, the older valid run still wins.
        github.zips.pop(12)
        match = preflight.find_reusable_evidence(
            github,
            repository=REPO,
            target_tree_sha=TREE,
            target_workflow_blob_sha=WORKFLOW,
            target_workflow_definition_sha=DEFINITION,
        )
        self.assertIsNotNone(match)
        self.assertEqual(match.run_id, 1)
        self.assertEqual(match.artifact_id, 10)

    def test_preflight_main_writes_reuse_and_fallback_outputs(self):
        env_base = {
            'GITHUB_REPOSITORY': REPO,
            'GITHUB_REF': 'refs/heads/master',
            'GITHUB_SHA': SHA,
            'GH_TOKEN': 'test-token',
            'RELEASE_VERSION': '2.0.0',
            'RELEASE_TYPE': 'release',
            'RELEASE_CHANGES': '中文更新说明',
        }
        github = FakeGitHub()
        run = make_run()
        self._add_run(github, run, make_evidence(run))
        with tempfile.TemporaryDirectory(prefix='taskdock-preflight-') as directory:
            output = Path(directory) / 'github-output'
            output.write_text('', encoding='utf-8')
            summary = Path(directory) / 'summary'
            env = {**env_base, 'GITHUB_OUTPUT': str(output), 'GITHUB_STEP_SUMMARY': str(summary)}
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(
                preflight, 'GitHubClient', return_value=github
            ), mock.patch.object(
                preflight,
                'target_identity',
                return_value=(TREE, WORKFLOW, DEFINITION),
            ), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(preflight.main(), 0)
            self.assertIn('reuse=true', output.read_text(encoding='utf-8'))
            self.assertIn('quality-run-id=1', output.read_text(encoding='utf-8'))
            self.assertIn('复用质量证据', summary.read_text(encoding='utf-8'))

            output.write_text('', encoding='utf-8')
            empty = FakeGitHub()
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(
                preflight, 'GitHubClient', return_value=empty
            ), mock.patch.object(
                preflight,
                'target_identity',
                return_value=(TREE, WORKFLOW, DEFINITION),
            ), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(preflight.main(), 0)
            self.assertIn('reuse=false', output.read_text(encoding='utf-8'))

            stale = FakeGitHub()
            stale.git_refs['heads/master'] = {'object': {'sha': 'f' * 40, 'type': 'commit'}}
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(
                preflight, 'GitHubClient', return_value=stale
            ), mock.patch.object(
                preflight,
                'target_identity',
                return_value=(TREE, WORKFLOW, DEFINITION),
            ), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(preflight.main(), 1)

    def test_expired_or_malformed_or_missing_artifacts_are_ignored(self):
        github = FakeGitHub()
        run = make_run()
        self._add_run(github, run, make_evidence(run), artifact_id=10, expired=True)
        self.assertIsNone(
            preflight.find_reusable_evidence(
                github,
                repository=REPO,
                target_tree_sha=TREE,
                target_workflow_blob_sha=WORKFLOW,
                target_workflow_definition_sha=DEFINITION,
            )
        )
        for payload in [
            zip_json({}, files={'other.txt': 'x'}),
            zip_json(
                {},
                files={
                    'a/quality-evidence.json': '{}',
                    'b/quality-evidence.json': '{}',
                },
            ),
            b'not a zip',
        ]:
            with self.subTest(payload=payload[:20]):
                with self.assertRaises((ValueError, zipfile.BadZipFile)):
                    preflight._load_evidence_zip(payload)


if __name__ == '__main__':
    unittest.main()
