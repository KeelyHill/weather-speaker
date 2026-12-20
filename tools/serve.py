"""Static dev server that enables cross-origin isolation (needed for SharedArrayBuffer / multithreaded WASM).

Usage:
  python3 serve.py [port]                        this computer and the local network, plain HTTP
  python3 serve.py [port] --local                this computer only (127.0.0.1)
  python3 serve.py [port] --cert C --key K       HTTPS, for phones on the same Wi-Fi

Default port is 8000.

On Keely's Mac, run it with Apple's Python (/usr/bin/python3). Homebrew's Python
doesn't have macOS's Local Network permission there, so connections from the phone
are cut off before Python reads them ("Errno 57 Socket is not connected").

Over plain HTTP, a phone only gets a partial page: browsers allow some features
(the Cache API that Piper uses, geolocation, multithreaded WASM) only on HTTPS
or localhost. For the full app on an iPhone, use HTTPS with a certificate the
phone trusts, for example from mkcert (https://github.com/FiloSottile/mkcert):

  mkcert -install
  mkcert -cert-file .tmp/cert.pem -key-file .tmp/key.pem localhost 127.0.0.1 <this-mac's-LAN-IP>
  python3 serve.py --cert .tmp/cert.pem --key .tmp/key.pem

Then on the iPhone: AirDrop rootCA.pem (from the folder `mkcert -CAROOT` prints) to
it, install the profile (Settings > General > VPN & Device Management), and turn on
full trust for it (Settings > General > About > Certificate Trust Settings).
Installing the profile is NOT enough: that full-trust switch is required too. Without
it, the server logs "SSLV3_ALERT_CERTIFICATE_UNKNOWN" and Safari says "This Connection
Is Not Secure ... does not support HTTPS", then fails.
(.tmp/ is gitignored, so the certificate and key stay out of git.)

Paths with a part that starts with "." (.git, .tmp, ...) are never served, because
other devices on the network can reach this server.
"""

import argparse
import errno
import http.server
import socket
import ssl
import sys
import urllib.parse


class IsolatedHandler(http.server.SimpleHTTPRequestHandler):
    timeout = 30  # seconds; a browser's idle spare connection can't hold a thread forever

    def setup(self):
        # The TLS handshake runs here, in this connection's own thread, so one slow or
        # broken client can't stall the server, and failures reach handle_error below.
        if isinstance(self.request, ssl.SSLSocket):
            self.request.settimeout(self.timeout)
            self.request.do_handshake()
        super().setup()

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        # Dev server: browsers (iPhone Safari especially) must recheck files, or edits go unseen.
        # no-cache still lets unchanged files come back as a quick 304.
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_head(self):
        path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
        if any(part.startswith(".") for part in path.replace("\\", "/").split("/") if part):
            self.send_error(404)
            return None
        return super().send_head()


# Browsers (Safari on iPhone especially) open spare connections and drop them
# unused. Those end in one of these errors and are harmless.
DROPPED = {errno.ENOTCONN, errno.ECONNRESET, errno.EPIPE, errno.ECONNABORTED, errno.ETIMEDOUT}


class Server(http.server.ThreadingHTTPServer):
    ssl_context = None

    def get_request(self):
        try:
            sock, addr = super().get_request()
        except OSError as err:
            print(f"connection failed while being accepted: {type(err).__name__}: {err}", file=sys.stderr)
            raise
        if self.ssl_context:
            sock = self.ssl_context.wrap_socket(sock, server_side=True, do_handshake_on_connect=False)
        return sock, addr

    def handle_error(self, request, client_address):
        err = sys.exc_info()[1]
        if isinstance(err, (ConnectionError, ssl.SSLError, TimeoutError)) or (
            isinstance(err, OSError) and err.errno in DROPPED
        ):
            # One line instead of a traceback, so a phone that can't connect is still visible.
            print(f"{client_address[0]} - connection dropped: {type(err).__name__}: {err}", file=sys.stderr)
            return
        super().handle_error(request, client_address)


def lan_ip():
    """This computer's address on the local network, or None. Sends no packets."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(("10.255.255.255", 1))
            return s.getsockname()[0]
        except OSError:
            return None


def main():
    parser = argparse.ArgumentParser(description="Weather Speaker dev server")
    parser.add_argument("port", nargs="?", type=int, default=8000)
    parser.add_argument("--local", action="store_true", help="listen on 127.0.0.1 only")
    parser.add_argument("--cert", help="certificate file (PEM); turns on HTTPS")
    parser.add_argument("--key", help="private key file (PEM) for --cert")
    args = parser.parse_args()
    if bool(args.cert) != bool(args.key):
        parser.error("--cert and --key go together")

    host = "127.0.0.1" if args.local else "0.0.0.0"
    server = Server((host, args.port), IsolatedHandler)
    scheme = "http"
    if args.cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(args.cert, args.key)
        server.ssl_context = context
        scheme = "https"

    print(f"Serving with COOP/COEP headers on {scheme}://localhost:{args.port}")
    if not args.local:
        ip = lan_ip()
        if ip:
            print(f"  On your phone (same Wi-Fi): {scheme}://{ip}:{args.port}")
        if scheme == "http":
            print("  Plain HTTP: on a phone, Piper, 'find my office' and multithreading won't work."
                  " See --cert in serve.py.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
