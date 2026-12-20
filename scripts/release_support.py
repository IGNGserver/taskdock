#!/usr/bin/env python3
"""Shared helpers for TaskDock release preflight and publication.

Only the standard library is used so the release workflow can invoke these
scripts without installing dependencies.
"""
from __future__ import annotations

import base64
import hashlib
import json
import re
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path

VERSION_PATTERN = re.compile(
    r'(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)'
    r'(?:-(?:alpha|beta|rc)\.(?:0|[1-9]\d*))?'
)
CHINESE_PATTERN = re.compile(r'[\u4e00-\u9fff]')
SHA256_PATTERN = re.compile(r'^sha256:[0-9a-f]{64}$')
COMMIT_SHA_PATTERN = re.compile(r'^[0-9a-f]{40}$')
DEFAULT_REGISTRY_IMAGE = 'ghcr.io/igngserver/taskdock'
DEFAULT_WORKFLOW_PATH = '.github/workflows/ci.yml'


class ReleaseInputError(ValueError):
    """The manually supplied release inputs are invalid."""


class GitHubError(RuntimeError):
    """A GitHub API request failed."""

    def __init__(self, method: str, url: str, status: int, body: str):
        self.method = method
        self.url = url
        self.status = status
        self.body = body
        snippet = body[:500]
        super().__init__(f'GitHub API {method} {url} returned HTTP {status}: {snippet}')


@dataclass
class HttpResponse:
    status: int
    headers: dict[str, str]
    body: bytes


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _request_once(
    method: str,
    url: str,
    headers: dict[str, str],
    data: bytes | None,
    timeout: int,
) -> HttpResponse:
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(request, timeout=timeout) as response:
            return HttpResponse(
                response.status,
                {key.lower(): value for key, value in response.headers.items()},
                response.read(),
            )
    except urllib.error.HTTPError as error:
        try:
            body = error.read()
            return HttpResponse(
                error.code,
                {key.lower(): value for key, value in error.headers.items()},
                body,
            )
        finally:
            error.close()


def http_request(
    method: str,
    url: str,
    *,
    headers: dict[str, str] | None = None,
    data: bytes | None = None,
    timeout: int = 90,
    max_redirects: int = 5,
) -> HttpResponse:
    """Perform an HTTP request without leaking Authorization across hosts."""
    current_url = url
    current_method = method
    current_data = data
    current_headers = dict(headers or {})
    for _ in range(max_redirects + 1):
        response = _request_once(
            current_method, current_url, current_headers, current_data, timeout
        )
        location = response.headers.get('location')
        if response.status in (301, 302, 303, 307, 308) and location:
            redirected = urllib.parse.urljoin(current_url, location)
            old_host = urllib.parse.urlsplit(current_url).netloc.lower()
            new_host = urllib.parse.urlsplit(redirected).netloc.lower()
            if old_host != new_host:
                current_headers = {
                    key: value
                    for key, value in current_headers.items()
                    if key.lower() != 'authorization'
                }
            if response.status == 303 or (
                response.status in (301, 302) and current_method not in ('GET', 'HEAD')
            ):
                current_method = 'GET'
                current_data = None
                current_headers = {
                    key: value
                    for key, value in current_headers.items()
                    if key.lower() != 'content-type'
                }
            current_url = redirected
            continue
        return response
    raise RuntimeError(f'too many redirects: {url}')


class GitHubClient:
    """Minimal GitHub REST client for the release workflow."""

    def __init__(
        self,
        repository: str,
        token: str,
        *,
        api_base: str = 'https://api.github.com',
        uploads_base: str = 'https://uploads.github.com',
    ):
        if not repository or '/' not in repository:
            raise ValueError(f'invalid repository: {repository!r}')
        if not token:
            raise ValueError('GH_TOKEN is required')
        self.repository = repository
        self.token = token
        self.api_base = api_base.rstrip('/')
        self.uploads_base = uploads_base.rstrip('/')

    def _request(
        self,
        method: str,
        url: str,
        *,
        data: bytes | None = None,
        headers: dict[str, str] | None = None,
        allow_404: bool = False,
        timeout: int = 90,
    ) -> HttpResponse | None:
        request_headers = {
            'Authorization': f'Bearer {self.token}',
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'taskdock-release-tool',
        }
        if headers:
            request_headers.update(headers)
        response = http_request(
            method, url, headers=request_headers, data=data, timeout=timeout
        )
        if response.status == 404 and allow_404:
            return None
        if not 200 <= response.status < 300:
            raise GitHubError(
                method,
                url,
                response.status,
                response.body.decode('utf-8', errors='replace'),
            )
        return response

    def api(
        self,
        method: str,
        path: str,
        *,
        data: object | None = None,
        allow_404: bool = False,
        timeout: int = 90,
    ) -> object | None:
        url = f'{self.api_base}/repos/{self.repository}{path}'
        body = None
        headers: dict[str, str] = {}
        if data is not None:
            body = json.dumps(data).encode('utf-8')
            headers['Content-Type'] = 'application/json'
        response = self._request(
            method,
            url,
            data=body,
            headers=headers,
            allow_404=allow_404,
            timeout=timeout,
        )
        if response is None or not response.body:
            return None
        return json.loads(response.body.decode('utf-8'))

    def get_git_ref(self, ref: str) -> dict | None:
        return self.api('GET', f'/git/ref/{urllib.parse.quote(ref, safe="/")}', allow_404=True)

    def list_releases(self) -> list[dict]:
        releases: list[dict] = []
        for page in range(1, 21):
            batch = self.api('GET', f'/releases?per_page=100&page={page}')
            if not isinstance(batch, list):
                raise GitHubError('GET', 'releases', 200, 'invalid release list response')
            releases.extend(batch)
            if len(batch) < 100:
                return releases
        raise GitHubError('GET', 'releases', 200, 'release pagination exceeded safety bound')

    def get_release(self, release_id: int) -> dict:
        return self.api('GET', f'/releases/{release_id}')

    def get_release_by_tag(self, tag: str) -> dict | None:
        return self.api('GET', f'/releases/tags/{urllib.parse.quote(tag, safe="")}', allow_404=True)

    def create_release(self, payload: dict) -> dict:
        return self.api('POST', '/releases', data=payload)

    def update_release(self, release_id: int, payload: dict) -> dict:
        return self.api('PATCH', f'/releases/{release_id}', data=payload)

    def upload_release_asset(self, release_id: int, name: str, content: bytes) -> dict:
        url = (
            f'{self.uploads_base}/repos/{self.repository}/releases/{release_id}/assets'
            f'?name={urllib.parse.quote(name, safe="")}'
        )
        response = self._request(
            'POST',
            url,
            data=content,
            headers={'Content-Type': 'application/octet-stream'},
            timeout=300,
        )
        assert response is not None
        return json.loads(response.body.decode('utf-8'))

    def delete_release_asset(self, asset_id: int) -> None:
        self.api('DELETE', f'/releases/assets/{asset_id}')

    def dispatch_release_published(self) -> None:
        self.api('POST', '/dispatches', data={'event_type': 'release-published'})

    def list_workflow_runs(self, workflow_file: str, event: str) -> list[dict]:
        query = urllib.parse.urlencode(
            {'event': event, 'status': 'success', 'per_page': 100}
        )
        data = self.api(
            'GET',
            f'/actions/workflows/{urllib.parse.quote(workflow_file, safe="")}/runs?{query}',
        )
        if not isinstance(data, dict) or not isinstance(data.get('workflow_runs'), list):
            raise GitHubError('GET', 'workflow runs', 200, 'invalid workflow runs response')
        return data['workflow_runs']

    def list_run_artifacts(self, run_id: int) -> list[dict]:
        data = self.api('GET', f'/actions/runs/{run_id}/artifacts?per_page=100')
        if not isinstance(data, dict) or not isinstance(data.get('artifacts'), list):
            raise GitHubError('GET', 'run artifacts', 200, 'invalid artifacts response')
        return data['artifacts']

    def download_artifact_zip(self, artifact_id: int) -> bytes | None:
        url = f'{self.api_base}/repos/{self.repository}/actions/artifacts/{artifact_id}/zip'
        response = self._request('GET', url, allow_404=True, timeout=180)
        if response is None:
            return None
        return response.body


def validate_release_inputs(
    version: str, release_type: str, changes: str
) -> tuple[str, str, str]:
    version = version.strip()
    changes = changes.strip()
    if release_type not in ('prerelease', 'release'):
        raise ReleaseInputError(f'未知发布类型: {release_type!r}')
    if not VERSION_PATTERN.fullmatch(version):
        raise ReleaseInputError(f'版本号格式不正确: {version}')
    if release_type == 'release' and '-' in version:
        raise ReleaseInputError('正式发布不能使用 alpha、beta 或 rc 预发布版本号。')
    if release_type == 'prerelease' and '-' not in version:
        raise ReleaseInputError('预发布必须使用带 alpha、beta 或 rc 后缀的版本号。')
    if not changes or not CHINESE_PATTERN.search(changes):
        raise ReleaseInputError('发布说明必须包含中文，并且不能是空白内容。')
    return version, release_type, changes


def release_tag(version: str) -> str:
    return f'v{version}'


def release_name(version: str) -> str:
    return f'TaskDock {version}'


def release_body(changes: str, version: str) -> str:
    changes = changes.strip()
    return (
        f'{changes}\n'
        '\n\n---\n\n'
        '## Docker 镜像\n\n'
        '```text\n'
        f'ghcr.io/igngserver/taskdock:{version}\n'
        '```\n'
        '\n## 本次附件\n\n'
        f'- 已签名 Android APK（`taskdock-android-v{version}.apk`）\n'
        f'- 未签名 iOS IPA（`taskdock-ios-v{version}.ipa`）\n'
        '- GitHub 自动提供的 Source code (zip) 和 Source code (tar.gz)\n'
    )


def parse_registry_image(image: str) -> tuple[str, str]:
    image = image.strip()
    parts = image.split('/')
    if len(parts) < 3 or any(not part for part in parts):
        raise ReleaseInputError(
            f'REGISTRY_IMAGE 必须是 registry/owner/repository 形式: {image!r}'
        )
    return parts[0], '/'.join(parts[1:])


def sha256_bytes(content: bytes) -> str:
    return 'sha256:' + hashlib.sha256(content).hexdigest()


def sha256_file(path: str | Path) -> str:
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(chunk)
    return 'sha256:' + digest.hexdigest()


def append_github_output(values: dict[str, object]) -> None:
    output_path = __import__('os').environ.get('GITHUB_OUTPUT')
    if not output_path:
        return
    lines: list[str] = []
    for key, value in values.items():
        text = str(value)
        if '\n' in text or '\r' in text:
            raise ValueError(f'GITHUB_OUTPUT value for {key} contains a newline')
        lines.append(f'{key}={text}\n')
    with open(output_path, 'a', encoding='utf-8') as handle:
        handle.writelines(lines)


def basic_auth_header(username: str, token: str) -> str:
    credentials = base64.b64encode(f'{username}:{token}'.encode()).decode()
    return f'Basic {credentials}'
