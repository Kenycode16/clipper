import shutil
import socket
import subprocess
import sys
import unittest
from pathlib import Path


def check_loopback_routes():
    subprocess.run(["ip", "link", "set", "lo", "up"], check=True)
    addresses = [(socket.AF_INET, "11.254.254.254", 32), (socket.AF_INET6, "2600:ffff::1", 128)]
    for _, address, prefix in addresses:
        subprocess.run(["ip", "address", "add", f"{address}/{prefix}", "dev", "lo"], check=True)

    with socket.socket(socket.AF_INET) as ipv4, socket.socket(socket.AF_INET6) as ipv6:
        endpoints = []
        for listener, (_, address, _) in zip((ipv4, ipv6), addresses):
            listener.bind((address, 0))
            listener.listen()
            endpoint = listener.getsockname()
            endpoints.append((address, endpoint[1]))
            with socket.create_connection(endpoints[-1], timeout=2):
                pass
            listener.accept()[0].close()

        rules = Path(__file__).with_name("egress.nft")
        subprocess.run(["nft", "-f", str(rules)], check=True)
        for endpoint in endpoints:
            try:
                with socket.create_connection(endpoint, timeout=2):
                    raise AssertionError(f"Egress to local address {endpoint} was allowed")
            except OSError as exc:
                if isinstance(exc, TimeoutError):
                    raise


class EgressTests(unittest.TestCase):
    def test_blocks_routes_to_globally_numbered_local_addresses(self):
        if not all(shutil.which(tool) for tool in ("unshare", "ip", "nft")):
            self.skipTest("requires Linux network namespace tooling")
        probe = subprocess.run(["unshare", "-Urn", "true"], capture_output=True, text=True)
        if probe.returncode:
            self.skipTest(probe.stderr.strip())
        subprocess.run(["unshare", "-Urn", sys.executable, __file__], check=True, timeout=15)


if __name__ == "__main__":
    check_loopback_routes()
