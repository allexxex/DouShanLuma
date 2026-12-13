using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace DouShanLuma.Agent;

internal sealed class PipeHost(string dir, Worker worker, int restarts = 0)
{
    private static string Hex(byte[] b) => Convert.ToHexStringLower(b);

    private static string Mac(string secret, string value) =>
        Hex(HMACSHA256.HashData(Encoding.UTF8.GetBytes(secret), Encoding.UTF8.GetBytes(value)));

    private static bool Equal(string? a, string b) =>
        a != null
        && a.Length == b.Length
        && CryptographicOperations.FixedTimeEquals(
            Encoding.ASCII.GetBytes(a),
            Encoding.ASCII.GetBytes(b)
        );

    private sealed class Lines(Stream stream)
    {
        private readonly byte[] buffer = new byte[4096];
        private int start,
            end;

        public async Task<string> Next(CancellationToken ct)
        {
            using var line = new MemoryStream();
            while (true)
            {
                if (start == end)
                {
                    end = await stream.ReadAsync(buffer, ct);
                    start = 0;
                    if (end == 0)
                        throw new EndOfStreamException();
                }
                var lf = Array.IndexOf(buffer, (byte)10, start, end - start);
                int n = (lf < 0 ? end : lf) - start;
                if (line.Length + n > 131072)
                    throw new InvalidDataException();
                line.Write(buffer, start, n);
                start += n;
                if (lf >= 0)
                {
                    start++;
                    return Encoding.UTF8.GetString(line.GetBuffer(), 0, (int)line.Length);
                }
            }
        }
    }

    public async Task Run(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                string secret = (
                    await File.ReadAllTextAsync(Path.Combine(dir, "ipc.key"), ct)
                ).Trim();
                if (secret.Length != 64 || !secret.All(Uri.IsHexDigit))
                    throw new InvalidDataException();
                var name =
                    "DouShanLuma-" + Hex(SHA256.HashData(Encoding.UTF8.GetBytes(secret)))[..16];
                using var pipe = new NamedPipeServerStream(
                    name,
                    PipeDirection.InOut,
                    1,
                    PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly
                );
                await pipe.WaitForConnectionAsync(ct);
                await Serve(pipe, secret, ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (Exception)
            {
                await Task.Delay(350, ct);
            }
        }
    }

    private async Task Serve(Stream pipe, string secret, CancellationToken stop)
    {
        using var connection = CancellationTokenSource.CreateLinkedTokenSource(stop);
        var ct = connection.Token;
        using var gate = new SemaphoreSlim(1);
        async Task Send(object value)
        {
            byte[] data = Encoding.UTF8.GetBytes(Wire.Encode(value) + "\n");
            await gate.WaitAsync(ct);
            try
            {
                await pipe.WriteAsync(data, ct);
                await pipe.FlushAsync(ct);
            }
            finally
            {
                gate.Release();
            }
        }
        var lines = new Lines(pipe);
        var nonce = Hex(RandomNumberGenerator.GetBytes(32));
        await Send(new { type = "hello", nonce });
        using var authTime = CancellationTokenSource.CreateLinkedTokenSource(ct);
        authTime.CancelAfter(4000);
        using var hello = JsonDocument.Parse(await lines.Next(authTime.Token));
        var auth = hello.RootElement;
        string? challenge = auth.GetProperty("challenge").GetString();
        if (
            auth.GetProperty("type").GetString() != "auth"
            || challenge?.Length != 64
            || !challenge.All(Uri.IsHexDigit)
            || !Equal(
                auth.GetProperty("proof").GetString(),
                Mac(secret, "core|" + nonce + "|" + challenge)
            )
        )
            return;
        await Send(new { type = "ready", proof = Mac(secret, "agent|" + nonce + "|" + challenge) });
        Task SendStatus() => Send(new
        {
            type = "status",
            data = worker.Current with { WorkerRestarts = restarts },
            workerMemoryMB = Environment.WorkingSet / 1048576
        });
        async Task Publish()
        {
            await SendStatus();
            while (!ct.IsCancellationRequested)
            {
                // A pending Worker call may wait for a switch or a scan that
                // both recovers a route and commits new messages. Publish the
                // resulting status before exposing that batch to the Core.
                var batch = await worker.Call((_, db) => db.Pending(), ct);
                await SendStatus();
                foreach (var data in batch)
                    await Send(new { type = "incoming", data });
                await Task.Delay(800, ct);
            }
        }
        async Task Receive()
        {
            while (!ct.IsCancellationRequested)
            {
                using var doc = JsonDocument.Parse(await lines.Next(ct));
                var msg = doc.RootElement;
                switch (msg.GetProperty("type").GetString())
                {
                    case "chat":
                        var command = msg.GetProperty("command").Deserialize<ChatCommand>(Wire.Json)
                            ?? throw new InvalidDataException();
                        var answer = await worker.Call(
                            (driver, _) => driver is VisibleChatHub hub
                                ? hub.Configure(command)
                                : new ChatReply(false, "managed_profile"), ct
                        );
                        await SendStatus();
                        await Send(new
                        {
                            type = "chat_result",
                            request = msg.GetProperty("request").GetString(),
                            data = answer,
                        });
                        break;
                    case "ack":
                    case "reject":
                        var a = msg.GetProperty("account").GetString()!;
                        var c = msg.GetProperty("conversation").GetString()!;
                        var n = msg.GetProperty("nativeId").GetString()!;
                        string? reason = msg.TryGetProperty("reason", out var error)
                            ? error.GetString()
                            : null;
                        await worker.Call(
                            (_, db) =>
                            {
                                if (reason == null)
                                    db.Ack(a, c, n);
                                else
                                    db.Reject(a, c, n, reason);
                                return true;
                            },
                            ct
                        );
                        break;
                    case "send":
                    case "inspect":
                        var job =
                            msg.GetProperty("job").Deserialize<Job>(Wire.Json)
                            ?? throw new InvalidDataException();
                        var request = msg.GetProperty("request").GetString();
                        bool inspect = msg.GetProperty("type").GetString() == "inspect";
                        var result = await worker.Call(
                            (driver, _) => driver.Execute(job, inspect),
                            ct
                        );
                        await Send(
                            new
                            {
                                type = "result",
                                request,
                                data = result,
                            }
                        );
                        break;
                    default:
                        throw new InvalidDataException();
                }
            }
        }
        var publisher = Publish();
        var receiver = Receive();
        try
        {
            await await Task.WhenAny(publisher, receiver);
        }
        finally
        {
            connection.Cancel();
            try
            {
                await Task.WhenAll(publisher, receiver);
            }
            catch (Exception) when (ct.IsCancellationRequested) { }
        }
    }
}
