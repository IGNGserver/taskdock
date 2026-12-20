#!/usr/bin/env python3
"""Publish a fully verified TaskDock release with resumable, fail-closed state.

The image build job prepares only an untagged/digest image and an image-meta
artifact. Public version tags, the GitHub Release and the stable `latest` tag
are all created here only after Android signing and the full quality gate have
passed. Every external mutation is idempotent and verifies the expected
commit/digest, so rerunning a failed publish job converges without overwriting
unrelated state.
"""
from __future__ import annotations

import json
import os
import re
import sys
import urllib.parse
from dataclasses import dataclass
from pathlib import Path

from release_support import (
    COMMIT_SHA_PATTERN,
    DEFAULT_REGISTRY_IMAGE,
    GitHubClient,
    ReleaseInputError,
    basic_auth_header,
    http_request,
    parse_registry_image,
    release_body,
    release_name,
    release_tag,
    sha256_bytes,
    validate_release_inputs,
)

ACCEPT_MANIFESTS = ', '.join(
    [
        'application/vnd.oci.image.index.v1+json',
        'application/vnd.docker.distribution.manifest.list.v2+json',
        'application/vnd.oci.image.manifest.v1+json',
        'application/vnd.docker.distribution.manifest.v2+json',
    ]
)
SHA256_DIGEST = re.compile(r'^sha256:[0-9a-f]{64}$')
REGISTRY_ACCEPT = ACCEPT_MANIFESTS


class PublishError(RuntimeError):
    """Publication cannot proceed safely."""


class RegistryError(RuntimeError):
    """A container registry request failed."""


class RegistryClient:
    def __init__(
        self,
        image: str,
        username: str,
        token: str,
        *,
        scheme: str = 'https',
    ):
        host, repository = parse_registry_image(image)
        if not username or not token:
            raise RegistryError('registry username and token are required')
        self.image = image
        self.host = host
        self.repository = repository
        self.scheme = scheme
        self.username = username
        self.token = token
        self._bearer: str | None = None
        self.base = f'{scheme}://{host}'

    def _bearer_token(self) -> str:
        if self._bearer:
            return self._bearer
        query = urllib.parse.urlencode(
            {
                'service': self.host,
                'scope': f'repository:{self.repository}:pull,push',
            }
        )
        response = http_request(
            'GET',
            f'{self.base}/token?{query}',
            headers={
                'Authorization': basic_auth_header(self.username, self.token),
                'User-Agent': 'taskdock-release-tool',
            },
            timeout=60,
        )
        if response.status != 200:
            raise RegistryError(
                f'registry token request failed: HTTP {response.status} '
                f'{response.body[:300]!r}'
            )
        try:
            payload = json.loads(response.body.decode('utf-8'))
            bearer = payload.get('token') or payload.get('access_token')
        except ValueError as error:
            raise RegistryError('registry token response is not JSON') from error
        if not isinstance(bearer, str) or not bearer:
            raise RegistryError('registry token response did not include a token')
        self._bearer = bearer
        return bearer

    def _request(
        self,
        method: str,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        data: bytes | None = None,
        timeout: int = 180,
    ):
        request_headers = {'User-Agent': 'taskdock-release-tool'}
        if headers:
            request_headers.update(headers)
        for refreshed in (False, True):
            request_headers['Authorization'] = f'Bearer {self._bearer_token()}'
            response = http_request(
                method,
                f'{self.base}{path}',
                headers=request_headers,
                data=data,
                timeout=timeout,
            )
            if response.status != 401 or refreshed:
                return response
            self._bearer = None
        raise AssertionError('unreachable')

    def _manifest_path(self, reference: str) -> str:
        return (
            f'/v2/{self.repository}/manifests/'
            f'{urllib.parse.quote(reference, safe=":")}'
        )

    def manifest_digest(self, reference: str) -> str | None:
        response = self._request(
            'HEAD',
            self._manifest_path(reference),
            headers={'Accept': REGISTRY_ACCEPT},
        )
        if response.status == 404:
            return None
        if response.status != 200:
            raise RegistryError(
                f'registry manifest lookup {reference!r} failed: HTTP {response.status} '
                f'{response.body[:300]!r}'
            )
        digest = response.headers.get('docker-content-digest')
        if not digest:
            raise RegistryError(f'registry manifest lookup {reference!r} returned no digest')
        return digest.lower()

    def get_manifest(self, reference: str) -> tuple[bytes, str]:
        response = self._request(
            'GET',
            self._manifest_path(reference),
            headers={'Accept': REGISTRY_ACCEPT},
        )
        if response.status != 200:
            raise RegistryError(
                f'registry manifest fetch {reference!r} failed: HTTP {response.status} '
                f'{response.body[:300]!r}'
            )
        if SHA256_DIGEST.fullmatch(reference) and sha256_bytes(response.body) != reference:
            raise RegistryError(f'registry manifest bytes do not match digest {reference}')
        content_type = response.headers.get('content-type')
        if not content_type:
            raise RegistryError(f'registry manifest fetch {reference!r} returned no content type')
        return response.body, content_type

    def _get_blob(self, digest: str) -> bytes:
        if not SHA256_DIGEST.fullmatch(digest):
            raise RegistryError(f'invalid config blob digest: {digest!r}')
        response = self._request(
            'GET',
            f'/v2/{self.repository}/blobs/{urllib.parse.quote(digest, safe=":")}',
        )
        if response.status != 200:
            raise RegistryError(
                f'registry blob fetch {digest!r} failed: HTTP {response.status}'
            )
        if sha256_bytes(response.body) != digest:
            raise RegistryError(f'registry blob bytes do not match digest {digest}')
        return response.body

    def _verify_image_config(self, manifest_bytes: bytes, commit_sha: str, version: str) -> None:
        try:
            manifest = json.loads(manifest_bytes.decode('utf-8'))
        except ValueError as error:
            raise RegistryError('image manifest is not valid JSON') from error
        config_digest = (manifest.get('config') or {}).get('digest')
        if not isinstance(config_digest, str):
            raise RegistryError('image manifest has no config digest')
        config_bytes = self._get_blob(config_digest)
        try:
            config = json.loads(config_bytes.decode('utf-8'))
        except ValueError as error:
            raise RegistryError('image config is not valid JSON') from error
        runtime_config = config.get('config') if isinstance(config, dict) else None
        if not isinstance(runtime_config, dict):
            raise RegistryError('image config has no runtime config section')
        env = runtime_config.get('Env') or []
        labels = runtime_config.get('Labels') or {}
        if f'COMMIT_SHA={commit_sha}' not in env:
            raise PublishError(
                f'image COMMIT_SHA does not match release commit {commit_sha}'
            )
        if labels.get('org.opencontainers.image.revision') != commit_sha:
            raise PublishError(
                f'image revision label does not match release commit {commit_sha}'
            )
        if labels.get('org.opencontainers.image.version') != version:
            raise PublishError(
                f'image version label does not match release version {version}'
            )

    def verify_source(self, digest: str, commit_sha: str, version: str) -> None:
        if not SHA256_DIGEST.fullmatch(digest):
            raise PublishError(f'image digest is invalid: {digest!r}')
        manifest_bytes, content_type = self.get_manifest(digest)
        try:
            manifest = json.loads(manifest_bytes.decode('utf-8'))
        except ValueError as error:
            raise RegistryError('image manifest is not valid JSON') from error
        is_index = (
            'index' in content_type
            or 'list' in content_type
            or (isinstance(manifest, dict) and 'manifests' in manifest)
        )
        if not is_index:
            self._verify_image_config(manifest_bytes, commit_sha, version)
            return
        entries = manifest.get('manifests') if isinstance(manifest, dict) else None
        if not isinstance(entries, list) or not entries:
            raise RegistryError('image manifest index has no manifests')
        for entry in entries:
            child_digest = entry.get('digest') if isinstance(entry, dict) else None
            if not isinstance(child_digest, str) or not SHA256_DIGEST.fullmatch(child_digest):
                raise RegistryError('image manifest index contains an invalid digest')
            child_bytes, child_type = self.get_manifest(child_digest)
            if 'index' in child_type or 'list' in child_type:
                raise RegistryError('nested image manifest index is unsupported')
            self._verify_image_config(child_bytes, commit_sha, version)

    def ensure_version_tag(self, tag: str, expected_digest: str) -> str:
        current = self.manifest_digest(tag)
        if current == expected_digest:
            return 'present'
        if current is not None:
            raise PublishError(
                f'immutable image tag {tag} already exists with digest {current}, '
                f'expected {expected_digest}; refusing to overwrite.'
            )
        manifest_bytes, content_type = self.get_manifest(expected_digest)
        response = self._request(
            'PUT',
            self._manifest_path(tag),
            headers={'Content-Type': content_type},
            data=manifest_bytes,
        )
        if response.status not in (200, 201):
            raise RegistryError(
                f'registry tag creation {tag} failed: HTTP {response.status} '
                f'{response.body[:300]!r}'
            )
        if self.manifest_digest(tag) != expected_digest:
            raise RegistryError(f'registry tag {tag} does not resolve to expected digest')
        return 'created'

    def set_latest(self, expected_digest: str) -> str:
        current = self.manifest_digest('latest')
        if current == expected_digest:
            return 'present'
        manifest_bytes, content_type = self.get_manifest(expected_digest)
        response = self._request(
            'PUT',
            self._manifest_path('latest'),
            headers={'Content-Type': content_type},
            data=manifest_bytes,
        )
        if response.status not in (200, 201):
            raise RegistryError(
                f'registry latest update failed: HTTP {response.status} '
                f'{response.body[:300]!r}'
            )
        if self.manifest_digest('latest') != expected_digest:
            raise RegistryError('registry latest tag does not resolve to expected digest')
        return 'updated'


class GitHubReleaseApi:
    def __init__(self, client: GitHubClient):
        self.client = client

    def list_releases(self) -> list[dict]:
        return self.client.list_releases()

    def tag_commit(self, tag: str) -> str | None:
        reference = self.client.get_git_ref(f'tags/{tag}')
        if reference is None:
            return None
        obj = reference.get('object') or {}
        for _ in range(4):
            kind = obj.get('type')
            sha = obj.get('sha')
            if not isinstance(sha, str):
                raise PublishError(f'Git tag {tag} has no object sha')
            if kind == 'commit':
                return sha
            if kind == 'tag':
                tag_object = self.client.api('GET', f'/git/tags/{sha}')
                if not isinstance(tag_object, dict):
                    raise PublishError(f'Git tag {tag} object is invalid')
                obj = tag_object.get('object') or {}
                continue
            raise PublishError(f'Git tag {tag} points to unsupported object type {kind!r}')
        raise PublishError(f'Git tag {tag} object nesting is too deep')

    def create_release(self, payload: dict) -> dict:
        return self.client.create_release(payload)

    def get_release(self, release_id: int) -> dict:
        return self.client.get_release(release_id)

    def update_release(self, release_id: int, payload: dict) -> dict:
        return self.client.update_release(release_id, payload)

    def upload_asset(self, release_id: int, name: str, content: bytes) -> dict:
        return self.client.upload_release_asset(release_id, name, content)

    def delete_asset(self, asset_id: int) -> None:
        self.client.delete_release_asset(asset_id)

    def dispatch(self) -> None:
        self.client.dispatch_release_published()


@dataclass
class PublishResult:
    release_id: int
    draft_published: bool
    created_release: bool
    uploaded_asset: bool
    version_tags_created: list[str]
    latest_updated: bool


class ReleasePublisher:
    def __init__(
        self,
        *,
        github,
        registry,
        repository: str,
        sha: str,
        version: str,
        release_type: str,
        changes: str,
        apk_content: bytes,
        ipa_content: bytes,
        image_digest: str,
    ):
        self.github = github
        self.registry = registry
        self.repository = repository
        self.sha = sha
        self.version = version
        self.release_type = release_type
        self.changes = changes
        self.apk_content = apk_content
        self.ipa_content = ipa_content
        self.image_digest = image_digest
        self.tag = release_tag(version)
        self.asset_name = f'TaskDock-{version}-android.apk'
        self.ipa_asset_name = f'TaskDock-{version}-ios-unsigned.ipa'
        self.expected_assets: dict[str, tuple[bytes, int, str]] = {
            self.asset_name: (apk_content, len(apk_content), sha256_bytes(apk_content)),
            self.ipa_asset_name: (ipa_content, len(ipa_content), sha256_bytes(ipa_content)),
        }
        self.expected_prerelease = release_type == 'prerelease'
        self.body = release_body(changes, version)
        self.local_apk_digest = self.expected_assets[self.asset_name][2]
        self.local_apk_size = self.expected_assets[self.asset_name][1]

    def _verify_asset(self, asset: dict) -> None:
        name = str(asset.get('name'))
        expected = self.expected_assets.get(name)
        if expected is None:
            raise PublishError(f'existing asset name mismatch: {asset.get("name")!r}')
        _, expected_size, expected_digest = expected
        if asset.get('state') != 'uploaded':
            raise PublishError(
                f'asset {name} is not uploaded (state={asset.get("state")!r})'
            )
        if asset.get('size') != expected_size:
            raise PublishError(
                f'asset {name} size {asset.get("size")} != local size {expected_size}'
            )
        asset_digest = asset.get('digest')
        if asset_digest and asset_digest.lower() != expected_digest:
            raise PublishError(
                f'asset {name} digest {asset_digest} != local {expected_digest}'
            )

    def _verify_release_assets(self, release: dict, *, context: str) -> None:
        assets = release.get('assets', [])
        expected_names = set(self.expected_assets)
        unexpected = [asset for asset in assets if asset.get('name') not in expected_names]
        if unexpected:
            raise PublishError(
                f'{context} contains unexpected assets: '
                + ', '.join(str(asset.get('name')) for asset in unexpected)
            )
        if len(assets) != len(self.expected_assets):
            raise PublishError(
                f'{context} must contain only '
                + ', '.join(sorted(expected_names))
            )
        for name in self.expected_assets:
            matching = [asset for asset in assets if asset.get('name') == name]
            if len(matching) != 1:
                raise PublishError(
                    f'{context} does not have exactly one {name}'
                )
            self._verify_asset(matching[0])

    def _find_release(self) -> dict | None:
        matches = [
            release
            for release in self.github.list_releases()
            if release.get('tag_name') == self.tag
        ]
        if len(matches) > 1:
            raise PublishError(f'multiple releases exist for {self.tag}; refusing to choose one')
        return matches[0] if matches else None

    def _ensure_draft(self, release: dict | None) -> tuple[dict, bool]:
        if release is not None:
            if not release.get('draft'):
                raise PublishError('expected a draft release')
            target = release.get('target_commitish')
            if target not in (None, self.sha):
                raise PublishError(
                    f'draft release targets {target!r}, expected {self.sha!r}'
                )
            if bool(release.get('prerelease')) != self.expected_prerelease:
                raise PublishError('draft release prerelease flag does not match release type')
            payload = {}
            if release.get('name') != release_name(self.version):
                payload['name'] = release_name(self.version)
            if release.get('body') != self.body:
                payload['body'] = self.body
            if payload:
                self.github.update_release(int(release['id']), payload)
                release = self.github.get_release(int(release['id']))
            return release, False
        payload = {
            'tag_name': self.tag,
            'target_commitish': self.sha,
            'name': release_name(self.version),
            'body': self.body,
            'draft': True,
            'prerelease': self.expected_prerelease,
        }
        created = self.github.create_release(payload)
        if not isinstance(created, dict) or not created.get('id'):
            raise PublishError('GitHub did not return a created draft release id')
        return self.github.get_release(int(created['id'])), True

    def _ensure_asset(self, release_id: int) -> bool:
        release = self.github.get_release(release_id)
        expected_names = set(self.expected_assets)
        unexpected = [
            asset
            for asset in release.get('assets', [])
            if asset.get('name') not in expected_names
        ]
        if unexpected:
            raise PublishError(
                'release contains unexpected assets: '
                + ', '.join(str(asset.get('name')) for asset in unexpected)
            )
        uploaded_any = False
        for name, (content, _, _) in self.expected_assets.items():
            matching = [
                asset
                for asset in release.get('assets', [])
                if asset.get('name') == name
            ]
            if len(matching) > 1:
                raise PublishError(f'multiple assets named {name} exist')
            if matching:
                asset = matching[0]
                if asset.get('state') == 'uploaded':
                    self._verify_asset(asset)
                    continue
                # An interrupted upload can leave a non-uploaded asset behind; it is
                # not a published immutable asset, so remove it before retrying.
                self.github.delete_asset(int(asset['id']))
            uploaded = self.github.upload_asset(release_id, name, content)
            if not isinstance(uploaded, dict) or uploaded.get('name') != name:
                raise PublishError('uploaded asset name mismatch')
            uploaded_any = True
        release = self.github.get_release(release_id)
        self._verify_release_assets(release, context='release')
        return uploaded_any

    def run(self) -> PublishResult:
        if not SHA256_DIGEST.fullmatch(self.image_digest):
            raise PublishError(f'invalid image digest: {self.image_digest!r}')
        if not self.apk_content:
            raise PublishError('APK content is empty')
        if not self.ipa_content:
            raise PublishError('IPA content is empty')
        if not COMMIT_SHA_PATTERN.fullmatch(self.sha):
            raise PublishError(f'invalid release commit: {self.sha!r}')
        self.registry.verify_source(self.image_digest, self.sha, self.version)

        # Check every immutable version tag before making any public mutation.
        version_tags = [self.version, self.tag]
        existing_tags: dict[str, str | None] = {}
        for tag in version_tags:
            current = self.registry.manifest_digest(tag)
            if current is not None and current != self.image_digest:
                raise PublishError(
                    f'immutable image tag {tag} already exists with {current}, '
                    f'expected {self.image_digest}; refusing to overwrite.'
                )
            existing_tags[tag] = current

        release = self._find_release()
        tag_commit = self.github.tag_commit(self.tag)
        if tag_commit is not None and tag_commit != self.sha:
            raise PublishError(
                f'Git tag {self.tag} already points to {tag_commit}, expected {self.sha}'
            )

        published_before = False
        if release is not None and not release.get('draft'):
            published_before = True
            if bool(release.get('prerelease')) != self.expected_prerelease:
                raise PublishError('existing release prerelease flag does not match release type')
            if tag_commit != self.sha:
                raise PublishError(f'published release {self.tag} has no matching Git tag')
            self._verify_release_assets(release, context=f'published release {self.tag}')
        elif release is not None:
            if tag_commit is not None and tag_commit != self.sha:
                raise PublishError(f'Git tag {self.tag} points to a different commit')

        draft_created = False
        uploaded_asset = False
        if not published_before:
            release, draft_created = self._ensure_draft(release)
            uploaded_asset = self._ensure_asset(int(release['id']))

        # Immutable image version tags become public only after the installer assets
        # have been verified and before the release becomes visible.
        version_tags_created: list[str] = []
        for tag in version_tags:
            if existing_tags.get(tag) == self.image_digest:
                continue
            result = self.registry.ensure_version_tag(tag, self.image_digest)
            if result == 'created':
                version_tags_created.append(tag)

        if not published_before:
            self.github.update_release(int(release['id']), {'draft': False})
            release = self.github.get_release(int(release['id']))
            if release.get('draft'):
                raise PublishError('release is still a draft after publish request')

        tag_commit = self.github.tag_commit(self.tag)
        if tag_commit != self.sha:
            raise PublishError(
                f'published Git tag {self.tag} points to {tag_commit}, expected {self.sha}'
            )
        if bool(release.get('prerelease')) != self.expected_prerelease:
            raise PublishError('published release prerelease flag does not match release type')
        self._verify_release_assets(release, context='published release')

        for tag in version_tags:
            actual = self.registry.manifest_digest(tag)
            if actual != self.image_digest:
                raise PublishError(
                    f'immutable image tag {tag} does not resolve to expected digest after publish'
                )

        latest_updated = False
        if not self.expected_prerelease:
            if self.registry.set_latest(self.image_digest) == 'updated':
                latest_updated = True

        self.github.dispatch()
        return PublishResult(
            release_id=int(release['id']),
            draft_published=not published_before,
            created_release=draft_created,
            uploaded_asset=uploaded_asset,
            version_tags_created=version_tags_created,
            latest_updated=latest_updated,
        )


def _load_image_meta(path: str, expected_sha: str, expected_version: str) -> str:
    try:
        payload = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as error:
        raise PublishError(f'cannot read image meta {path}: {error}') from error
    if not isinstance(payload, dict):
        raise PublishError('image meta is not a JSON object')
    if payload.get('commit') != expected_sha:
        raise PublishError(
            f'image meta commit {payload.get("commit")!r} != release commit {expected_sha!r}'
        )
    if payload.get('version') != expected_version:
        raise PublishError(
            f'image meta version {payload.get("version")!r} != release version {expected_version!r}'
        )
    digest = payload.get('digest')
    if not isinstance(digest, str) or not SHA256_DIGEST.fullmatch(digest):
        raise PublishError(f'image meta digest is invalid: {digest!r}')
    return digest


def main() -> int:
    env = os.environ
    try:
        repository = env.get('GITHUB_REPOSITORY', '').strip()
        sha = env.get('GITHUB_SHA', '').strip()
        token = (env.get('GH_TOKEN') or env.get('GITHUB_TOKEN') or '').strip()
        username = env.get('GHCR_USERNAME', '').strip()
        image = env.get('REGISTRY_IMAGE', DEFAULT_REGISTRY_IMAGE).strip()
        apk_path = env.get('APK_PATH', '').strip()
        ipa_path = env.get('IPA_PATH', '').strip()
        image_meta_path = env.get('IMAGE_META_PATH', '').strip()
        version, release_type, changes = validate_release_inputs(
            env.get('RELEASE_VERSION', ''),
            env.get('RELEASE_TYPE', ''),
            env.get('RELEASE_CHANGES', ''),
        )
        if not repository or '/' not in repository:
            raise PublishError('GITHUB_REPOSITORY is required')
        if not COMMIT_SHA_PATTERN.fullmatch(sha):
            raise PublishError('GITHUB_SHA is required')
        if not token or not username:
            raise PublishError('GH_TOKEN and GHCR_USERNAME are required')
        if not apk_path or not ipa_path or not image_meta_path:
            raise PublishError('APK_PATH, IPA_PATH and IMAGE_META_PATH are required')
        expected_apk = Path(apk_path)
        if expected_apk.name != f'TaskDock-{version}-android.apk':
            raise PublishError(
                f'APK filename {expected_apk.name!r} does not match release version {version}'
            )
        expected_ipa = Path(ipa_path)
        if expected_ipa.name != f'TaskDock-{version}-ios-unsigned.ipa':
            raise PublishError(
                f'IPA filename {expected_ipa.name!r} does not match release version {version}'
            )
        apk_content = expected_apk.read_bytes()
        ipa_content = expected_ipa.read_bytes()
        image_digest = _load_image_meta(image_meta_path, sha, version)
        github = GitHubReleaseApi(GitHubClient(repository, token))
        registry = RegistryClient(image, username, token)
        result = ReleasePublisher(
            github=github,
            registry=registry,
            repository=repository,
            sha=sha,
            version=version,
            release_type=release_type,
            changes=changes,
            apk_content=apk_content,
            ipa_content=ipa_content,
            image_digest=image_digest,
        ).run()
        print(
            'Published release state verified: '
            f'release={result.release_id} newlyPublished={result.draft_published} '
            f'createdRelease={result.created_release} uploadedAsset={result.uploaded_asset} '
            f'createdVersionTags={result.version_tags_created or []} '
            f'latestUpdated={result.latest_updated}'
        )
        return 0
    except (ReleaseInputError, PublishError, RegistryError, OSError) as error:
        print(f'FAIL: publication aborted without assuming cross-service atomicity: {error}', file=sys.stderr)
        return 1
    except Exception as error:  # noqa: BLE001 - publication must fail closed
        print(f'FAIL: publication crashed: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
