#!/usr/bin/env python3
from __future__ import annotations

import hashlib
import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

sys.path.insert(0, str(Path(__file__).resolve().parent))
import release_publish as rp  # noqa: E402
from release_publish import PublishError  # noqa: E402
from release_support import sha256_bytes  # noqa: E402

HOST = '127.0.0.1'


class RegistryState:
    def __init__(self, commit_sha: str, version: str):
        config = {
            'config': {
                'Env': [f'COMMIT_SHA={commit_sha}'],
                'Labels': {
                    'org.opencontainers.image.revision': commit_sha,
                    'org.opencontainers.image.version': version,
                },
            }
        }
        config_bytes = json.dumps(config).encode()
        config_digest = sha256_bytes(config_bytes)
        self.blobs = {config_digest: config_bytes}
        manifest = {
            'schemaVersion': 2,
            'mediaType': 'application/vnd.oci.image.manifest.v1+json',
            'config': {
                'mediaType': 'application/vnd.oci.image.config.v1+json',
                'digest': config_digest,
                'size': len(config_bytes),
            },
            'layers': [],
        }
        self.manifest_bytes = json.dumps(manifest).encode()
        self.manifest_digest = sha256_bytes(self.manifest_bytes)
        self.content_type = 'application/vnd.oci.image.manifest.v1+json'
        self.manifests = {
            self.manifest_digest: (self.manifest_bytes, self.content_type),
        }
        self.token_requests = 0
        self.auth_headers = []
        self.lock = threading.Lock()


class RegistryHandler(BaseHTTPRequestHandler):
    server: 'RegistryServer'

    def log_message(self, format, *args):  # noqa: A002
        return

    def _send(self, status: int, body: bytes = b'', headers: dict | None = None):
        self.send_response(status)
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if self.command != 'HEAD' and body:
            self.wfile.write(body)

    def _state(self) -> RegistryState:
        return self.server.state

    def do_GET(self):
        self._handle(False)

    def do_HEAD(self):
        self._handle(True)

    def _handle(self, head: bool):
        state = self._state()
        path = self.path.split('?', 1)[0]
        if path == '/token':
            with state.lock:
                state.token_requests += 1
            body = json.dumps({'token': 'test-bearer'}).encode()
            self._send(200, body, {'Content-Type': 'application/json'})
            return
        auth = self.headers.get('Authorization')
        if auth is not None:
            with state.lock:
                state.auth_headers.append(auth)
        prefix = '/v2/owner/repo/'
        if path.startswith(prefix + 'manifests/'):
            reference = unquote(path[len(prefix + 'manifests/'):])
            with state.lock:
                found = state.manifests.get(reference)
            if found is None:
                self._send(404)
                return
            body, content_type = found
            self._send(
                200,
                b'' if head else body,
                {
                    'Content-Type': content_type,
                    'Docker-Content-Digest': sha256_bytes(body),
                },
            )
            return
        if path.startswith(prefix + 'blobs/'):
            digest = unquote(path[len(prefix + 'blobs/'):])
            with state.lock:
                blob = state.blobs.get(digest)
            if blob is None:
                self._send(404)
                return
            self._send(200, blob, {'Content-Type': 'application/octet-stream'})
            return
        self._send(404)

    def do_PUT(self):
        state = self._state()
        path = self.path.split('?', 1)[0]
        prefix = '/v2/owner/repo/manifests/'
        if not path.startswith(prefix):
            self._send(404)
            return
        reference = unquote(path[len(prefix):])
        length = int(self.headers.get('Content-Length', '0'))
        body = self.rfile.read(length)
        content_type = self.headers.get('Content-Type')
        if not content_type or content_type == 'application/octet-stream':
            self._send(400)
            return
        with state.lock:
            state.manifests[reference] = (body, content_type)
        self._send(
            201,
            b'',
            {'Docker-Content-Digest': sha256_bytes(body), 'Location': f'/v2/owner/repo/manifests/{reference}'},
        )


class RegistryServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, handler, state):
        super().__init__(address, handler)
        self.state = state


class RegistryClientLocalTest(unittest.TestCase):
    def setUp(self):
        self.state = RegistryState('c' * 40, '2.0.0')
        self.server = RegistryServer((HOST, 0), RegistryHandler, self.state)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        port = self.server.server_address[1]
        self.client = rp.RegistryClient(
            f'{HOST}:{port}/owner/repo', 'tester', 'read-token', scheme='http'
        )

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)

    def test_verify_source_reads_manifest_and_config_and_checks_identity(self):
        self.client.verify_source(self.state.manifest_digest, 'c' * 40, '2.0.0')
        self.assertGreaterEqual(self.state.token_requests, 1)
        self.assertTrue(all(header.startswith('Bearer ') for header in self.state.auth_headers))
        with self.assertRaises(PublishError):
            self.client.verify_source(self.state.manifest_digest, 'f' * 40, '2.0.0')
        with self.assertRaises(PublishError):
            self.client.verify_source(self.state.manifest_digest, 'c' * 40, '2.0.1')

    def test_index_manifest_entries_are_all_verified(self):
        index = {
            'schemaVersion': 2,
            'mediaType': 'application/vnd.oci.image.index.v1+json',
            'manifests': [
                {
                    'mediaType': 'application/vnd.oci.image.manifest.v1+json',
                    'digest': self.state.manifest_digest,
                    'size': len(self.state.manifest_bytes),
                }
            ],
        }
        body = json.dumps(index).encode()
        digest = sha256_bytes(body)
        self.state.manifests[digest] = (body, 'application/vnd.oci.image.index.v1+json')
        self.client.verify_source(digest, 'c' * 40, '2.0.0')
        with self.assertRaises(PublishError):
            self.client.verify_source(digest, 'f' * 40, '2.0.0')

    def test_tags_are_created_idempotently_and_conflicts_fail_closed(self):
        self.assertIsNone(self.client.manifest_digest('2.0.0'))
        self.assertEqual(
            self.client.ensure_version_tag('2.0.0', self.state.manifest_digest), 'created'
        )
        self.assertEqual(
            self.client.ensure_version_tag('2.0.0', self.state.manifest_digest), 'present'
        )
        self.assertEqual(self.client.manifest_digest('2.0.0'), self.state.manifest_digest)
        with self.assertRaises(PublishError):
            self.client.ensure_version_tag('2.0.0', 'sha256:' + '9' * 64)

    def test_latest_is_updated_only_on_explicit_call_and_verified(self):
        self.assertEqual(self.client.set_latest(self.state.manifest_digest), 'updated')
        self.assertEqual(self.client.manifest_digest('latest'), self.state.manifest_digest)
        self.assertEqual(self.client.set_latest(self.state.manifest_digest), 'present')


if __name__ == '__main__':
    unittest.main()
