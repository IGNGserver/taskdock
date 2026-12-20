#!/usr/bin/env python3
from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release_publish as publish_module  # noqa: E402
from release_publish import (  # noqa: E402
    PublishError,
    ReleasePublisher,
    _load_image_meta,
)
from release_support import (  # noqa: E402
    parse_registry_image,
    sha256_bytes,
    validate_release_inputs,
)

REPO = 'IGNGserver/taskdock'
SHA = 'c' * 40
IMAGE_DIGEST = 'sha256:' + '1' * 64
APK = b'taskdock-signed-apk-fixture'
IPA = b'taskdock-unsigned-ipa-fixture'
ASSET_NAME = 'TaskDock-2.0.0-android.apk'
IPA_ASSET_NAME = 'TaskDock-2.0.0-ios-unsigned.ipa'


class InjectedFailure(RuntimeError):
    pass


class FakeGitHub:
    def __init__(self, events):
        self.events = events
        self.releases = {}
        self.assets = {}
        self.tags = {}
        self.next_release_id = 1
        self.next_asset_id = 1
        self.fail_create = False
        self.fail_publish = False
        self.fail_upload = False
        self.dispatches = 0

    def _asset_view(self, asset):
        return dict(asset)

    def _release_view(self, release):
        view = {key: value for key, value in release.items() if key != 'asset_ids'}
        view['assets'] = [
            self._asset_view(self.assets[asset_id])
            for asset_id in release['asset_ids']
            if asset_id in self.assets
        ]
        return view

    def list_releases(self):
        return [self._release_view(release) for release in self.releases.values()]

    def tag_commit(self, tag):
        return self.tags.get(tag)

    def create_release(self, payload):
        if self.fail_create:
            raise InjectedFailure('create_release')
        release_id = self.next_release_id
        self.next_release_id += 1
        release = {
            'id': release_id,
            'tag_name': payload['tag_name'],
            'target_commitish': payload.get('target_commitish'),
            'name': payload.get('name'),
            'body': payload.get('body'),
            'draft': bool(payload.get('draft', False)),
            'prerelease': bool(payload.get('prerelease', False)),
            'asset_ids': [],
        }
        self.releases[release_id] = release
        self.events.append(('github.create_release', payload['tag_name']))
        return self._release_view(release)

    def get_release(self, release_id):
        return self._release_view(self.releases[release_id])

    def update_release(self, release_id, payload):
        release = self.releases[release_id]
        if self.fail_publish and payload.get('draft') is False:
            raise InjectedFailure('publish')
        release.update(payload)
        if payload.get('draft') is False and release['tag_name'] not in self.tags:
            self.tags[release['tag_name']] = release['target_commitish']
            self.events.append(('github.publish', release['tag_name']))
        elif payload.get('draft') is not False:
            self.events.append(('github.update_release', release['tag_name']))
        return self._release_view(release)

    def upload_asset(self, release_id, name, content):
        if self.fail_upload:
            raise InjectedFailure('upload')
        asset_id = self.next_asset_id
        self.next_asset_id += 1
        asset = {
            'id': asset_id,
            'name': name,
            'state': 'uploaded',
            'size': len(content),
            'digest': sha256_bytes(content),
            'content': content,
        }
        self.assets[asset_id] = asset
        self.releases[release_id]['asset_ids'].append(asset_id)
        self.events.append(('github.upload_asset', name))
        return self._asset_view(asset)

    def delete_asset(self, asset_id):
        asset = self.assets.pop(asset_id)
        for release in self.releases.values():
            if asset_id in release['asset_ids']:
                release['asset_ids'].remove(asset_id)
        self.events.append(('github.delete_asset', asset['name']))

    def dispatch(self):
        self.dispatches += 1
        self.events.append(('github.dispatch',))


class FakeRegistry:
    def __init__(self, events):
        self.events = events
        self.tags = {'latest': 'sha256:' + 'f' * 64}
        self.fail_tags = set()
        self.fail_latest = False
        self.verified = None

    def verify_source(self, digest, commit_sha, version):
        self.verified = (digest, commit_sha, version)
        self.events.append(('registry.verify_source', digest))
        if digest != IMAGE_DIGEST:
            raise PublishError('unexpected digest')

    def manifest_digest(self, tag):
        return self.tags.get(tag)

    def ensure_version_tag(self, tag, expected):
        if tag in self.fail_tags:
            self.fail_tags.remove(tag)
            raise InjectedFailure(f'ensure {tag}')
        current = self.tags.get(tag)
        if current == expected:
            self.events.append(('registry.tag_present', tag))
            return 'present'
        if current is not None:
            raise PublishError(f'tag {tag} conflict')
        self.tags[tag] = expected
        self.events.append(('registry.create_tag', tag))
        return 'created'

    def set_latest(self, expected):
        if self.fail_latest:
            self.fail_latest = False
            raise InjectedFailure('latest')
        current = self.tags.get('latest')
        if current == expected:
            self.events.append(('registry.latest_present',))
            return 'present'
        self.tags['latest'] = expected
        self.events.append(('registry.latest_update',))
        return 'updated'


class ReleasePublishTest(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.github = FakeGitHub(self.events)
        self.registry = FakeRegistry(self.events)

    def publisher(self, *, version='2.0.0', release_type='release', changes='修复中文说明', apk=APK, ipa=IPA):
        return ReleasePublisher(
            github=self.github,
            registry=self.registry,
            repository=REPO,
            sha=SHA,
            version=version,
            release_type=release_type,
            changes=changes,
            apk_content=apk,
            ipa_content=ipa,
            image_digest=IMAGE_DIGEST,
        )

    def test_fresh_stable_release_orders_public_mutations_after_verified_asset(self):
        result = self.publisher().run()
        self.assertTrue(result.draft_published)
        self.assertTrue(result.created_release)
        self.assertTrue(result.uploaded_asset)
        self.assertEqual(result.version_tags_created, ['2.0.0', 'v2.0.0'])
        self.assertTrue(result.latest_updated)
        self.assertEqual(self.github.tags['v2.0.0'], SHA)
        self.assertEqual(self.registry.tags['2.0.0'], IMAGE_DIGEST)
        self.assertEqual(self.registry.tags['v2.0.0'], IMAGE_DIGEST)
        self.assertEqual(self.registry.tags['latest'], IMAGE_DIGEST)
        release = next(iter(self.github.releases.values()))
        self.assertFalse(release['draft'])
        self.assertFalse(release['prerelease'])
        self.assertEqual(len(release['asset_ids']), 2)
        assets_by_name = {self.github.assets[aid]['name']: self.github.assets[aid] for aid in release['asset_ids']}
        self.assertEqual(set(assets_by_name), {ASSET_NAME, IPA_ASSET_NAME})
        self.assertEqual(assets_by_name[ASSET_NAME]['digest'], sha256_bytes(APK))
        self.assertEqual(assets_by_name[IPA_ASSET_NAME]['digest'], sha256_bytes(IPA))
        # Public image version tags are not created before the APK asset is verified.
        names = [event[0] for event in self.events]
        self.assertLess(names.index('github.upload_asset'), names.index('registry.create_tag'))
        self.assertLess(names.index('registry.create_tag'), names.index('github.publish'))
        self.assertLess(names.index('github.publish'), names.index('registry.latest_update'))
        self.assertLess(names.index('registry.latest_update'), names.index('github.dispatch'))

    def test_prerelease_never_moves_latest(self):
        old_latest = self.registry.tags['latest']
        result = self.publisher(version='2.0.1-rc.1', release_type='prerelease').run()
        self.assertFalse(result.latest_updated)
        self.assertEqual(self.registry.tags['latest'], old_latest)
        release = next(iter(self.github.releases.values()))
        self.assertTrue(release['prerelease'])
        self.assertEqual(self.registry.tags['2.0.1-rc.1'], IMAGE_DIGEST)
        self.assertEqual(self.registry.tags['v2.0.1-rc.1'], IMAGE_DIGEST)
        self.assertNotIn('registry.latest_update', [event[0] for event in self.events])

    def test_interrupted_before_version_tags_resumes_without_reupload(self):
        self.registry.fail_tags.add('2.0.0')
        with self.assertRaises(InjectedFailure):
            self.publisher().run()
        self.assertEqual(len(self.github.releases), 1)
        self.assertTrue(next(iter(self.github.releases.values()))['draft'])
        self.assertEqual(len(self.github.assets), 2)
        first_release_id = next(iter(self.github.releases))
        self.events.clear()
        result = self.publisher().run()
        self.assertEqual(result.release_id, first_release_id)
        self.assertFalse(result.created_release)
        self.assertFalse(result.uploaded_asset)
        self.assertEqual(result.version_tags_created, ['2.0.0', 'v2.0.0'])
        self.assertTrue(result.draft_published)
        self.assertEqual(len(self.github.releases), 1)
        self.assertEqual(len(self.github.assets), 2)
        self.assertFalse(next(iter(self.github.releases.values()))['draft'])
        self.assertEqual(self.registry.tags['latest'], IMAGE_DIGEST)
        self.assertEqual(self.github.dispatches, 1)

    def test_interrupted_after_first_version_tag_resumes(self):
        self.registry.fail_tags.add('v2.0.0')
        with self.assertRaises(InjectedFailure):
            self.publisher().run()
        self.assertEqual(self.registry.tags.get('2.0.0'), IMAGE_DIGEST)
        self.assertNotIn('v2.0.0', self.registry.tags)
        self.events.clear()
        result = self.publisher().run()
        self.assertEqual(result.version_tags_created, ['v2.0.0'])
        self.assertFalse(result.created_release)
        self.assertFalse(result.uploaded_asset)
        self.assertEqual(self.registry.tags['v2.0.0'], IMAGE_DIGEST)
        self.assertTrue(result.draft_published)

    def test_interrupted_after_release_publish_before_latest_resumes(self):
        self.registry.fail_latest = True
        with self.assertRaises(InjectedFailure):
            self.publisher().run()
        release = next(iter(self.github.releases.values()))
        self.assertFalse(release['draft'])
        self.assertNotEqual(self.registry.tags['latest'], IMAGE_DIGEST)
        self.assertEqual(self.github.dispatches, 0)
        self.events.clear()
        result = self.publisher().run()
        self.assertFalse(result.draft_published)
        self.assertFalse(result.created_release)
        self.assertFalse(result.uploaded_asset)
        self.assertEqual(result.version_tags_created, [])
        self.assertTrue(result.latest_updated)
        self.assertEqual(self.registry.tags['latest'], IMAGE_DIGEST)
        self.assertEqual(len(self.github.releases), 1)
        self.assertEqual(len(self.github.assets), 2)
        self.assertEqual(self.github.dispatches, 1)

    def test_duplicate_complete_run_does_not_mutate_release_or_version_tags(self):
        self.publisher().run()
        release_id = next(iter(self.github.releases))
        asset_ids = list(self.github.releases[release_id]['asset_ids'])
        tags = dict(self.registry.tags)
        self.events.clear()
        result = self.publisher().run()
        self.assertFalse(result.draft_published)
        self.assertFalse(result.created_release)
        self.assertFalse(result.uploaded_asset)
        self.assertEqual(result.version_tags_created, [])
        self.assertFalse(result.latest_updated)
        self.assertEqual(len(self.github.releases), 1)
        self.assertEqual(self.github.releases[release_id]['asset_ids'], asset_ids)
        self.assertEqual(self.registry.tags, tags)
        names = [event[0] for event in self.events]
        self.assertNotIn('github.create_release', names)
        self.assertNotIn('github.upload_asset', names)
        self.assertNotIn('github.publish', names)
        self.assertNotIn('registry.create_tag', names)
        self.assertNotIn('registry.latest_update', names)
        # Duplicate website dispatch is safe: the Website workflow is idempotent
        # and serialized by its own concurrency group.
        self.assertEqual(self.github.dispatches, 2)

    def test_conflicting_version_image_tag_fails_before_any_mutation(self):
        self.registry.tags['2.0.0'] = 'sha256:' + '9' * 64
        with self.assertRaises(PublishError):
            self.publisher().run()
        self.assertEqual(len(self.github.releases), 0)
        self.assertEqual(len(self.github.assets), 0)
        self.assertNotIn('github.create_release', [event[0] for event in self.events])
        self.assertEqual(self.registry.tags['latest'], 'sha256:' + 'f' * 64)
        self.assertNotIn('v2.0.0', self.registry.tags)

    def test_existing_published_release_with_wrong_asset_digest_is_rejected(self):
        self.github.releases[1] = {
            'id': 1,
            'tag_name': 'v2.0.0',
            'target_commitish': SHA,
            'name': 'TaskDock 2.0.0',
            'body': 'old body',
            'draft': False,
            'prerelease': False,
            'asset_ids': [1, 2],
        }
        self.github.next_release_id = 2
        self.github.assets[1] = {
            'id': 1,
            'name': ASSET_NAME,
            'state': 'uploaded',
            'size': len(APK),
            'digest': 'sha256:' + '8' * 64,
        }
        self.github.assets[2] = {
            'id': 2,
            'name': IPA_ASSET_NAME,
            'state': 'uploaded',
            'size': len(IPA),
            'digest': sha256_bytes(IPA),
        }
        self.github.next_asset_id = 3
        self.github.tags['v2.0.0'] = SHA
        with self.assertRaises(PublishError):
            self.publisher().run()
        self.assertNotIn('registry.create_tag', [event[0] for event in self.events])
        self.assertNotIn('registry.latest_update', [event[0] for event in self.events])
        self.assertEqual(self.registry.tags['latest'], 'sha256:' + 'f' * 64)

    def test_partial_starter_asset_is_removed_and_reuploaded(self):
        self.github.releases[1] = {
            'id': 1,
            'tag_name': 'v2.0.0',
            'target_commitish': SHA,
            'name': 'TaskDock 2.0.0',
            'body': 'old draft body',
            'draft': True,
            'prerelease': False,
            'asset_ids': [1],
        }
        self.github.next_release_id = 2
        self.github.assets[1] = {
            'id': 1,
            'name': ASSET_NAME,
            'state': 'starter',
            'size': 0,
            'digest': None,
        }
        self.github.next_asset_id = 2
        result = self.publisher().run()
        self.assertFalse(result.created_release)
        self.assertTrue(result.uploaded_asset)
        self.assertIn('github.delete_asset', [event[0] for event in self.events])
        self.assertEqual(len(self.github.assets), 2)
        self.assertTrue(all(a['state'] == 'uploaded' for a in self.github.assets.values()))
        self.assertFalse(self.github.releases[1]['draft'])
        # The draft body is converged to the expected renderer output.
        self.assertIn('修复中文说明', self.github.releases[1]['body'])
        self.assertEqual(self.registry.tags['latest'], IMAGE_DIGEST)

    def test_published_release_missing_image_version_tags_is_converged(self):
        self.github.releases[1] = {
            'id': 1,
            'tag_name': 'v2.0.0',
            'target_commitish': SHA,
            'name': 'TaskDock 2.0.0',
            'body': 'old body',
            'draft': False,
            'prerelease': False,
            'asset_ids': [1, 2],
        }
        self.github.next_release_id = 2
        self.github.assets[1] = {
            'id': 1,
            'name': ASSET_NAME,
            'state': 'uploaded',
            'size': len(APK),
            'digest': sha256_bytes(APK),
        }
        self.github.assets[2] = {
            'id': 2,
            'name': IPA_ASSET_NAME,
            'state': 'uploaded',
            'size': len(IPA),
            'digest': sha256_bytes(IPA),
        }
        self.github.next_asset_id = 3
        self.github.tags['v2.0.0'] = SHA
        result = self.publisher().run()
        self.assertFalse(result.created_release)
        self.assertFalse(result.uploaded_asset)
        self.assertEqual(result.version_tags_created, ['2.0.0', 'v2.0.0'])
        self.assertTrue(result.latest_updated)
        self.assertEqual(self.registry.tags['2.0.0'], IMAGE_DIGEST)
        self.assertEqual(self.registry.tags['v2.0.0'], IMAGE_DIGEST)
        self.assertEqual(self.github.dispatches, 1)

    def test_image_meta_must_match_commit_version_and_digest(self):
        with tempfile.TemporaryDirectory(prefix='taskdock-meta-') as directory:
            path = Path(directory) / 'image-meta.json'
            path.write_text(
                json.dumps(
                    {'digest': IMAGE_DIGEST, 'commit': SHA, 'version': '2.0.0'}
                ),
                encoding='utf-8',
            )
            self.assertEqual(_load_image_meta(str(path), SHA, '2.0.0'), IMAGE_DIGEST)
            for changes in [
                {'commit': 'f' * 40},
                {'version': '2.0.1'},
                {'digest': 'sha256:bad'},
            ]:
                payload = {'digest': IMAGE_DIGEST, 'commit': SHA, 'version': '2.0.0'}
                payload.update(changes)
                path.write_text(json.dumps(payload), encoding='utf-8')
                with self.subTest(changes=changes):
                    with self.assertRaises(PublishError):
                        _load_image_meta(str(path), SHA, '2.0.0')

    def test_publish_main_wires_verified_files_and_clients(self):
        with tempfile.TemporaryDirectory(prefix='taskdock-publish-') as directory:
            root = Path(directory)
            apk = root / 'TaskDock-2.0.0-android.apk'
            apk.write_bytes(APK)
            ipa = root / 'TaskDock-2.0.0-ios-unsigned.ipa'
            ipa.write_bytes(IPA)
            meta = root / 'image-meta.json'
            meta.write_text(
                json.dumps({'digest': IMAGE_DIGEST, 'commit': SHA, 'version': '2.0.0'}),
                encoding='utf-8',
            )
            env = {
                'GITHUB_REPOSITORY': REPO,
                'GITHUB_SHA': SHA,
                'GH_TOKEN': 'test-token',
                'GHCR_USERNAME': 'tester',
                'REGISTRY_IMAGE': 'ghcr.io/igngserver/taskdock',
                'RELEASE_VERSION': '2.0.0',
                'RELEASE_TYPE': 'release',
                'RELEASE_CHANGES': '中文说明',
                'APK_PATH': str(apk),
                'IPA_PATH': str(ipa),
                'IMAGE_META_PATH': str(meta),
            }
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(
                publish_module, 'GitHubReleaseApi', return_value=self.github
            ), mock.patch.object(
                publish_module, 'RegistryClient', return_value=self.registry
            ), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(publish_module.main(), 0)
            self.assertEqual(len(self.github.releases), 1)
            self.assertFalse(next(iter(self.github.releases.values()))['draft'])
            self.assertEqual(self.registry.tags['latest'], IMAGE_DIGEST)

            env['IMAGE_META_PATH'] = str(meta)
            meta.write_text(
                json.dumps({'digest': IMAGE_DIGEST, 'commit': 'f' * 40, 'version': '2.0.0'}),
                encoding='utf-8',
            )
            with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(
                publish_module, 'GitHubReleaseApi', return_value=self.github
            ), mock.patch.object(
                publish_module, 'RegistryClient', return_value=self.registry
            ), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(publish_module.main(), 1)

    def test_unexpected_sha256_sidecar_asset_is_rejected(self):
        self.github.releases[1] = {
            'id': 1,
            'tag_name': 'v2.0.0',
            'target_commitish': SHA,
            'name': 'TaskDock 2.0.0',
            'body': 'old draft body',
            'draft': True,
            'prerelease': False,
            'asset_ids': [1],
        }
        self.github.next_release_id = 2
        self.github.assets[1] = {
            'id': 1,
            'name': f'{IPA_ASSET_NAME}.sha256',
            'state': 'uploaded',
            'size': 64,
            'digest': None,
        }
        self.github.next_asset_id = 2
        with self.assertRaises(PublishError):
            self.publisher().run()

    def test_registry_image_and_input_validation(self):
        self.assertEqual(
            parse_registry_image('ghcr.io/igngserver/taskdock'),
            ('ghcr.io', 'igngserver/taskdock'),
        )
        for image in ['', 'ghcr.io/taskdock', 'ghcr.io//taskdock']:
            with self.subTest(image=image):
                with self.assertRaises(Exception):
                    parse_registry_image(image)
        version, release_type, changes = validate_release_inputs(
            '2.0.0', 'release', '数据库迁移说明'
        )
        self.assertEqual((version, release_type, changes), ('2.0.0', 'release', '数据库迁移说明'))


if __name__ == '__main__':
    unittest.main()
