using System.Collections.Concurrent;
using FlaUI.UIA3;

namespace DouShanLuma.Agent;

public interface IChatDriver
{
    Status Status { get; }
    bool Changed();
    void Poll();
    Result Execute(Job job, bool inspect);
}

internal sealed class Worker : IDisposable
{
    private readonly BlockingCollection<Action<IChatDriver, Ledger>> queue = new(128);
    private readonly CancellationTokenSource stop = new();
    private readonly Thread thread;
    private long progress;
    public long Progress => Interlocked.Read(ref progress);
    public volatile Status Current = new("client_closed", null, "", "starting");

    public Worker(string dir, string process, Func<Ledger, IChatDriver>? createDriver = null)
    {
        thread = new Thread(() =>
        {
            int delay = 2000;
            while (!stop.IsCancellationRequested)
            {
                long started = Environment.TickCount64;
                try
                {
                    using var uia = new UIA3Automation();
                    using var ledger = new Ledger(dir);
                    var profile = Profile.Load(dir);
                    IChatDriver driver = createDriver != null ? createDriver(ledger)
                        : profile == null && process == "douyinim"
                        ? new VisibleChatHub(dir, uia, ledger, new VisibleDesktop(uia))
                        : new ChatDriver(uia, profile, ledger, process);
                    // The visible desktop polls on a timer, without a UIA event
                    // source. A queued call still wakes TryTake immediately.
                    int wakeInterval = driver is VisibleChatHub ? 750 : 180;
                    long next = 0, changesDue = 0,
                        lastScan = 0;
                    while (!stop.IsCancellationRequested)
                    {
                        long now = Environment.TickCount64;
                        if (now >= next || (now >= changesDue && now - lastScan >= 180 && driver.Changed()))
                        {
                            driver.Poll();
                            Current = driver.Status;
                            lastScan = Environment.TickCount64;
                            next = lastScan + 750;
                        }
                        if (
                            queue.TryTake(
                                out var action,
                                (int)Math.Clamp(next - Environment.TickCount64, 0, wakeInterval),
                                stop.Token
                            )
                        )
                        {
                            action(driver, ledger);
                            if (driver is VisibleChatHub visible)
                                next = visible.NextPoll(next, lastScan);
                            else if (driver is ChatDriver managed)
                            {
                                changesDue = managed.ScanAfter(lastScan);
                                next = Math.Max(next, changesDue);
                            }
                        }
                        Interlocked.Increment(ref progress);
                    }
                }
                catch (OperationCanceledException) when (stop.IsCancellationRequested) { break; }
                catch (Exception)
                {
                    // Reopen the same ledger and persisted cursors after transient
                    // COM or storage failures. Never replay a dispatched action here.
                    Current = new("degraded", null, "", "agent_storage_or_profile_error");
                    Interlocked.Increment(ref progress);
                    if (Environment.TickCount64 - started > 30000) delay = 2000;
                    if (stop.Token.WaitHandle.WaitOne(delay)) break;
                    delay = Math.Min(delay * 2, 30000);
                }
            }
        })
        {
            IsBackground = true,
            Name = "DouShanLuma UIA",
        };
        thread.SetApartmentState(ApartmentState.MTA);
        thread.Start();
    }

    public Task<T> Call<T>(Func<IChatDriver, Ledger, T> action, CancellationToken token)
    {
        var task = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (
            !queue.TryAdd(
                (driver, db) =>
                {
                    if (token.IsCancellationRequested)
                    {
                        task.TrySetCanceled(token);
                        return;
                    }
                    try
                    {
                        var result = action(driver, db);
                        Current = driver.Status;
                        task.TrySetResult(result);
                    }
                    catch (Exception e)
                    {
                        task.TrySetException(e);
                    }
                }
            )
        )
            throw new IOException("worker_busy");
        return task.Task.WaitAsync(token);
    }

    public void Dispose()
    {
        stop.Cancel();
        if (thread.Join(2500))
        {
            queue.Dispose();
            stop.Dispose();
        }
    }
}
