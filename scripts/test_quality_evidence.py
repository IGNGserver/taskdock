#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import quality_evidence as evidence  # noqa: E402


class QualityEvidenceUnitTest(unittest.TestCase):
    def test_trusted_workflow_requires_unchanged_workflow_and_known_base(self):
        base = 'a' * 40
        common = dict(
            event='pull_request',
            workflow_path=evidence.QUALITY_WORKFLOW_PATH,
            head_workflow_definition='sha256:' + '7' * 64,
            base_sha=base,
            base_workflow_definition='sha256:' + '7' * 64,
        )

        def check(**overrides):
            return evidence.compute_trusted_workflow(**{**common, **overrides})

        self.assertTrue(check())
        self.assertFalse(check(base_workflow_definition='sha256:' + '8' * 64))
        self.assertFalse(check(event='workflow_dispatch'))
        self.assertFalse(check(base_sha=None))
        self.assertFalse(check(base_sha='0' * 40))
        self.assertFalse(check(base_workflow_definition=None))
        self.assertFalse(check(workflow_path='.github/workflows/other.yml'))

    def test_same_repo_only_accepts_same_repository_changes(self):
        self.assertTrue(
            evidence.compute_same_repo(
                event='push',
                repository='IGNGserver/taskdock',
                pull_request_head_repo=None,
            )
        )
        self.assertTrue(
            evidence.compute_same_repo(
                event='pull_request',
                repository='IGNGserver/taskdock',
                pull_request_head_repo='IGNGserver/taskdock',
            )
        )
        self.assertFalse(
            evidence.compute_same_repo(
                event='pull_request',
                repository='IGNGserver/taskdock',
                pull_request_head_repo='fork/taskdock',
            )
        )
        self.assertFalse(
            evidence.compute_same_repo(
                event='workflow_dispatch',
                repository='IGNGserver/taskdock',
                pull_request_head_repo=None,
            )
        )

    def _build(self, **overrides):
        values = dict(
            repository='IGNGserver/taskdock',
            event='pull_request',
            workflow_path=evidence.QUALITY_WORKFLOW_PATH,
            workflow_blob_sha='b' * 40,
            workflow_definition_sha='sha256:' + '7' * 64,
            tested_commit_sha='c' * 40,
            tested_tree_sha='d' * 40,
            base_sha='a' * 40,
            base_workflow_blob_sha='b' * 40,
            base_workflow_definition_sha='sha256:' + '7' * 64,
            pull_request_head_repo='IGNGserver/taskdock',
            checks={job: 'success' for job in evidence.REQUIRED_QUALITY_JOBS},
            run_id='123',
            run_attempt='2',
            pr_number='9',
            node_version='v24.18.0',
            package_manager='pnpm@11.18.0',
        )
        values.update(overrides)
        return evidence.build_evidence(**values)

    def test_build_evidence_rejects_failed_or_missing_jobs(self):
        with self.assertRaises(evidence.EvidenceError):
            self._build(checks={'static': 'success', 'browser': 'failure', 'browser_real': 'skipped'})
        with self.assertRaises(evidence.EvidenceError):
            self._build(checks={'static': 'success', 'browser': 'success'})
        with self.assertRaises(evidence.EvidenceError):
            self._build(run_id='not-a-number')

    def test_build_evidence_keeps_untrusted_metadata_explicit(self):
        untrusted = self._build(
            event='push',
            base_sha='0' * 40,
            base_workflow_blob_sha=None,
            base_workflow_definition_sha=None,
            pull_request_head_repo=None,
        )
        self.assertTrue(untrusted['fullSuite'])
        self.assertFalse(untrusted['trustedWorkflow'])
        self.assertTrue(untrusted['sameRepo'])
        fork = self._build(pull_request_head_repo='fork/taskdock')
        self.assertFalse(fork['sameRepo'])

    def test_cli_collects_test_tree_and_metadata_only_commit(self):
        with tempfile.TemporaryDirectory(prefix='taskdock-evidence-') as directory:
            root = Path(directory)
            subprocess.run(['git', 'init', '-q'], cwd=root, check=True)
            subprocess.run(['git', 'config', 'user.email', 'test@example.invalid'], cwd=root, check=True)
            subprocess.run(['git', 'config', 'user.name', 'Test'], cwd=root, check=True)
            (root / 'package.json').write_text(
                json.dumps({'packageManager': 'pnpm@11.18.0'}), encoding='utf-8'
            )
            workflow = root / '.github/workflows/ci.yml'
            workflow.parent.mkdir(parents=True)
            workflow.write_text('name: quality\n', encoding='utf-8')
            (root / 'README.md').write_text('base\n', encoding='utf-8')
            subprocess.run(['git', 'add', '.'], cwd=root, check=True)
            subprocess.run(['git', 'commit', '-q', '-m', 'base'], cwd=root, check=True)
            base = subprocess.check_output(
                ['git', 'rev-parse', 'HEAD'], cwd=root, text=True
            ).strip()
            # A pure metadata change keeps the trusted quality workflow intact.
            (root / 'README.md').write_text('metadata only\n', encoding='utf-8')
            subprocess.run(['git', 'add', 'README.md'], cwd=root, check=True)
            subprocess.run(['git', 'commit', '-q', '-m', 'docs'], cwd=root, check=True)
            head = subprocess.check_output(
                ['git', 'rev-parse', 'HEAD'], cwd=root, text=True
            ).strip()
            old_cwd = os.getcwd()
            os.chdir(root)
            try:
                result = evidence.collect_evidence(
                    {
                        'GITHUB_REPOSITORY': 'IGNGserver/taskdock',
                        'GITHUB_SHA': head,
                        'GITHUB_EVENT_NAME': 'pull_request',
                        'GITHUB_RUN_ID': '1',
                        'GITHUB_RUN_ATTEMPT': '1',
                        'BASE_SHA': base,
                        'PR_HEAD_REPO': 'IGNGserver/taskdock',
                        'PR_NUMBER': '1',
                        'STATIC_RESULT': 'success',
                        'BROWSER_RESULT': 'success',
                        'BROWSER_REAL_RESULT': 'success',
                    },
                    workflow_path=evidence.QUALITY_WORKFLOW_PATH,
                )
                self.assertTrue(result['trustedWorkflow'])
                self.assertTrue(result['sameRepo'])
                self.assertTrue(result['fullSuite'])
                self.assertTrue(result['workflowDefinitionSha'].startswith('sha256:'))
                self.assertEqual(result['testedTreeSha'], subprocess.check_output(
                    ['git', 'rev-parse', 'HEAD^{tree}'], cwd=root, text=True
                ).strip())

                # Changing the workflow relative to the base invalidates reuse.
                workflow.write_text('name: quality\n# changed\n', encoding='utf-8')
                subprocess.run(['git', 'add', '.github/workflows/ci.yml'], cwd=root, check=True)
                subprocess.run(['git', 'commit', '-q', '-m', 'ci'], cwd=root, check=True)
                head2 = subprocess.check_output(
                    ['git', 'rev-parse', 'HEAD'], cwd=root, text=True
                ).strip()
                changed = evidence.collect_evidence(
                    {
                        'GITHUB_REPOSITORY': 'IGNGserver/taskdock',
                        'GITHUB_SHA': head2,
                        'GITHUB_EVENT_NAME': 'push',
                        'GITHUB_RUN_ID': '2',
                        'GITHUB_RUN_ATTEMPT': '1',
                        'BASE_SHA': head,
                        'STATIC_RESULT': 'success',
                        'BROWSER_RESULT': 'success',
                        'BROWSER_REAL_RESULT': 'success',
                    },
                    workflow_path=evidence.QUALITY_WORKFLOW_PATH,
                )
                self.assertFalse(changed['trustedWorkflow'])

                # Changing a local composite action also invalidates reuse.
                action = root / '.github/actions/demo/action.yml'
                action.parent.mkdir(parents=True)
                action.write_text('name: demo\nruns:\n  using: composite\n  steps: []\n', encoding='utf-8')
                subprocess.run(['git', 'add', '.github/actions'], cwd=root, check=True)
                subprocess.run(['git', 'commit', '-q', '-m', 'action'], cwd=root, check=True)
                head3 = subprocess.check_output(
                    ['git', 'rev-parse', 'HEAD'], cwd=root, text=True
                ).strip()
                action_changed = evidence.collect_evidence(
                    {
                        'GITHUB_REPOSITORY': 'IGNGserver/taskdock',
                        'GITHUB_SHA': head3,
                        'GITHUB_EVENT_NAME': 'push',
                        'GITHUB_RUN_ID': '3',
                        'GITHUB_RUN_ATTEMPT': '1',
                        'BASE_SHA': head2,
                        'STATIC_RESULT': 'success',
                        'BROWSER_RESULT': 'success',
                        'BROWSER_REAL_RESULT': 'success',
                    },
                    workflow_path=evidence.QUALITY_WORKFLOW_PATH,
                )
                self.assertFalse(action_changed['trustedWorkflow'])
            finally:
                os.chdir(old_cwd)


if __name__ == '__main__':
    unittest.main()
