"""Static dev server that enables cross-origin isolation (needed for SharedArrayBuffer / multithreaded WASM).

Usage: python3 serve.py [port]    (default port 8000, serves on 127.0.0.1)
"""

import http.server
import sys


class IsolatedHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        super().end_headers()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), IsolatedHandler)
    print(f"Serving on http://127.0.0.1:{port} with COOP/COEP headers")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
