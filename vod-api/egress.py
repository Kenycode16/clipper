"""Outbound HTTPS for upstream media: every connection, including redirects, goes to a vetted public address."""

import http.client
import ipaddress
import socket
import urllib.error
import urllib.parse
import urllib.request


class EgressDenied(OSError):
    pass


def public_addresses(host, port=443):
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise EgressDenied("Couldn't reach the VOD host.") from exc
    addresses = []
    for family, _, _, _, sockaddr in infos:
        ip = ipaddress.ip_address(sockaddr[0].split("%", 1)[0])
        if not (getattr(ip, "ipv4_mapped", None) or ip).is_global:
            raise EgressDenied("The VOD host is not reachable from this server.")
        addresses.append((family, sockaddr))
    if not addresses:
        raise EgressDenied("Couldn't reach the VOD host.")
    return addresses


class PinnedHTTPSConnection(http.client.HTTPSConnection):
    """Resolves once, refuses non-public answers, then connects to exactly the vetted address."""

    def connect(self):
        error = None
        for family, sockaddr in public_addresses(self.host, self.port):
            sock = socket.socket(family, socket.SOCK_STREAM)
            if self.timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                sock.settimeout(self.timeout)
            try:
                sock.connect(sockaddr)
            except OSError as exc:
                sock.close()
                error = exc
                continue
            self.sock = self._context.wrap_socket(sock, server_hostname=self.host)
            return
        raise error


class PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(PinnedHTTPSConnection, req, context=self._context)


def is_safe_url(url):
    parts = urllib.parse.urlsplit(url)
    return parts.scheme == "https" and bool(parts.hostname) and not parts.username and not parts.password


class HttpsOnlyRedirects(urllib.request.HTTPRedirectHandler):
    max_redirections = 5

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not is_safe_url(newurl):
            raise urllib.error.HTTPError(newurl, code, "Refusing an unsafe redirect", headers, fp)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), PinnedHTTPSHandler(), HttpsOnlyRedirects())


def safe_open(url, headers=None, timeout=20):
    if not is_safe_url(url):
        raise EgressDenied("The VOD returned an unsupported stream address.")
    try:
        return _OPENER.open(urllib.request.Request(url, headers=headers or {}), timeout=timeout)
    except urllib.error.HTTPError:
        raise
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, OSError):
            raise exc.reason from None
        raise
