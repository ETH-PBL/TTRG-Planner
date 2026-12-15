#!/usr/bin/env python3
"""Serve the website locally for testing, without browser caching.

Python's built-in `python3 -m http.server` sends no Cache-Control header, so browsers keep using old
copies of scripts, styles and map data for a while after they change (most visibly inside the 3D
viewers' iframes). This server sends `Cache-Control: no-store`, so every reload shows the current files.

    python3 docs/tools/serve.py            # http://localhost:8000
    python3 docs/tools/serve.py 8080       # other port
"""
import functools
import http.server
import sys
from pathlib import Path

DOCS = Path(__file__).resolve().parents[1]


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    handler = functools.partial(NoCacheHandler, directory=str(DOCS))
    with http.server.ThreadingHTTPServer(('127.0.0.1', port), handler) as httpd:
        print(f'Serving {DOCS} at http://localhost:{port} (no caching). Ctrl+C to stop.')
        httpd.serve_forever()


if __name__ == '__main__':
    main()
