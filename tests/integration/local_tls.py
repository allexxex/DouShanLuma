"""Ephemeral TLS termination for the loopback AstrBot acceptance run."""
import asyncio
import ipaddress
import ssl
from datetime import datetime, timedelta, timezone

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID


async def start_tls(root, port, upstream, *, soak=False):
    now = datetime.now(timezone.utc)
    # A soak can run for 24 h, then reconnect once more to check persisted IDs.
    # Existing TLS sessions can outlive their certificate, new handshakes cannot.
    expiration = now + timedelta(hours=25 if soak else 1)
    ca_key, leaf_key = (ec.generate_private_key(ec.SECP256R1()) for _ in range(2))
    ca_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "DouShanLuma temporary test CA")])
    leaf_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])

    def cert(subject, public_key):
        return (x509.CertificateBuilder().subject_name(subject).issuer_name(ca_name)
                .public_key(public_key).serial_number(x509.random_serial_number())
                .not_valid_before(now - timedelta(minutes=5)).not_valid_after(expiration))

    ca = (cert(ca_name, ca_key.public_key())
          .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
          .sign(ca_key, hashes.SHA256()))
    leaf = (cert(leaf_name, leaf_key.public_key())
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), False)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), False)
            .sign(ca_key, hashes.SHA256()))
    certificate = root / "listener.pem"
    private_key = root / "listener.key"
    certificate.write_bytes(leaf.public_bytes(serialization.Encoding.PEM))
    private_key.write_bytes(leaf_key.private_bytes(serialization.Encoding.PEM,
                            serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate, private_key)
    private_key.unlink()

    async def proxy(reader, writer):
        target = None
        try:
            incoming, target = await asyncio.open_connection("127.0.0.1", upstream)

            async def copy(source, destination):
                while data := await source.read(65536):
                    destination.write(data)
                    await destination.drain()
                destination.close()

            await asyncio.gather(copy(reader, target), copy(incoming, writer))
        except (OSError, asyncio.CancelledError):
            pass
        finally:
            writer.close()
            if target:
                target.close()

    server = await asyncio.start_server(proxy, "127.0.0.1", port, ssl=context)
    (root / "test-ca.pem").write_bytes(ca.public_bytes(serialization.Encoding.PEM))
    return server
