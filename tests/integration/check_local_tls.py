"""Check the temporary WSS listener without a model or changes to machine trust."""
import asyncio
import ipaddress
import ssl
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography import x509

from local_tls import start_tls


class TemporaryListener(unittest.IsolatedAsyncioTestCase):
    async def test_short_session(self):
        await self.check_listener(False)

    async def test_final_restart_after_a_day(self):
        await self.check_listener(True)

    async def check_listener(self, soak):
        async def echo(reader, writer):
            try:
                writer.write(await reader.readexactly(1))
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            async with await asyncio.start_server(echo, "127.0.0.1", 0) as backend:
                local = backend.sockets[0].getsockname()[1]
                async with await start_tls(root, 0, local, soak=soak) as listener:
                    self.assertFalse((root / "listener.key").exists())
                    ca_file = root / "test-ca.pem"
                    ca = x509.load_pem_x509_certificate(ca_file.read_bytes())
                    leaf = x509.load_pem_x509_certificate((root / "listener.pem").read_bytes())
                    ca.verify_directly_issued_by(ca)
                    leaf.verify_directly_issued_by(ca)
                    names = leaf.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
                    self.assertEqual(list(names), [x509.IPAddress(ipaddress.ip_address("127.0.0.1"))])
                    now = datetime.now(timezone.utc)
                    for cert in (ca, leaf):
                        self.assertLessEqual(cert.not_valid_before_utc, now)
                        # Include the old failing third restart and last reconnect, without
                        # changing the system clock or weakening the live TLS verification.
                        for minute in ([30, 59, 90, 1440] if soak else [30]):
                            self.assertGreater(cert.not_valid_after_utc, now + timedelta(minutes=minute))
                        self.assertLessEqual(cert.not_valid_after_utc, now + timedelta(hours=25 if soak else 1))
                    client = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
                    client.load_verify_locations(cafile=str(ca_file))
                    address = listener.sockets[0].getsockname()
                    for _ in range(3):
                        reader, writer = await asyncio.wait_for(asyncio.open_connection(*address, ssl=client), 5)
                        try:
                            writer.write(b"x")
                            await writer.drain()
                            self.assertEqual(await asyncio.wait_for(reader.readexactly(1), 5), b"x")
                        finally:
                            writer.close()
                            await writer.wait_closed()


if __name__ == "__main__":
    unittest.main()
