using System.Text.Json;
using DouShanLuma.Agent;
using VirtualChatWindow = ChatHubTests.VirtualChatWindow;

// Used by the regression runner and isolated local self-check. It drives
// the same polling thread,
// visible driver, authenticated pipe and ledger as the installed tray.
internal static class VisiblePipeFixture
{
    public static void Configure(string dir, VirtualChatWindow window, bool extended=false)
    {
        window.AddThird();
        if (extended)
            foreach (string name in new[]{"Dan","Eva","Fong"}) window.AddContact(name,name[..1]);
        if (!File.Exists(Path.Combine(dir, "visible-chat.json")))
            new VisibleChatSettings([], "new").Save(dir, window.Titles.Select(name =>
                new VisibleChatProfile("fixture", name[..1].ToLowerInvariant(), name, "anchor-"+name[..1], true, true)).ToArray());
    }

    public static void Bind(IChatDriver hub, VirtualChatWindow desktop)
    {
        foreach (string title in desktop.Titles.Append("Alice"))
        {
            desktop.Open = title;
            hub.Poll();
        }
        if (hub.Status.Chats?.Length!=desktop.Titles.Length || hub.Status.Chats.Any(c=>!c.Bound))
            throw new InvalidDataException("Missing fixture bindings");
    }

    public static async Task Run()
    {
        Console.InputEncoding = new System.Text.UTF8Encoding(false);
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        var home = new DirectoryInfo(Environment.GetEnvironmentVariable("DSL_HOME") ?? throw new InvalidDataException());
        if (home.Parent?.FullName != new DirectoryInfo(Path.GetTempPath()).FullName.TrimEnd('\\')
            || !System.Text.RegularExpressions.Regex.IsMatch(home.Name, "^dsl-e2e-[a-zA-Z0-9]{6}$")
            || !File.Exists(Path.Combine(home.FullName,"synthetic-window.flag")))
            throw new InvalidDataException("Expected a dedicated test home");
        string dir = home.FullName;
        string state = Path.Combine(dir,"fixture-history.json");
        var window = new VirtualChatWindow();
        bool endurance = Environment.GetEnvironmentVariable("DSL_SYNTHETIC_SIX") == "1";
        Configure(dir,window,endurance);
        window.SupportsPassive=endurance;
        window.AlternateLayouts=true;
        if (File.Exists(state)) window.Load(state);
        // On a real client restart the previous database can outlive the UI.
        // Never prime the fixture by visiting every sender in this scenario.
        bool emptyStart = !endurance && Environment.GetEnvironmentVariable("DSL_SYNTHETIC_EMPTY_HOME") == "1";
        if (emptyStart)
        {
            if (!File.Exists(state) || !File.Exists(Path.Combine(dir, "agent.sqlite")))
                throw new InvalidDataException("An empty restart needs the original fixture history");
            window.Placeholder = window.HideAll = true;
        }
        string drafts = Path.Combine(dir, "fixture-drafts.json");
        if (endurance && File.Exists(drafts))
        {
            var saved = JsonSerializer.Deserialize<Dictionary<string,string>>(File.ReadAllText(drafts), Wire.Json)!;
            foreach (var d in saved) window.Drafts[d.Key] = d.Value;
            File.Delete(drafts);
        }
        using var quit = new CancellationTokenSource();
        using var msaa = Environment.GetEnvironmentVariable("DSL_SYNTHETIC_MSAA") == "1"
            ? new NativeAccessibleDesktop(window) : null;
        IVisibleDesktop source = msaa is null ? window : msaa;
        using var worker = new Worker(dir, "synthetic", ledger => new VisibleChatHub(dir, null, ledger, source));
        await worker.Call((hub,_) =>
        {
            if (emptyStart) hub.Poll();
            else Bind(hub,window);
            return true;
        }, quit.Token);
        var pipe = new PipeHost(dir,worker).Run(quit.Token);
        Console.WriteLine(Wire.Encode(new { ready=true }));
        try
        {
            while (await Console.In.ReadLineAsync() is { } line)
            {
                using var json=JsonDocument.Parse(line);
                var command=json.RootElement;
                var op=command.GetProperty("op").GetString();
                var result=await worker.Call((driver,db)=>
                {
                    string Name() => command.GetProperty("title").GetString()!;
                    switch(op)
                    {
                        case "in":
                            foreach (var item in command.GetProperty("messages").EnumerateArray())
                                window.Append(item.GetProperty("title").GetString()!,item.GetProperty("text").GetString()!);
                            break;
                        case "open":
                            if (emptyStart && (window.HideAll || window.Hide == Name()
                                || window.DuplicateTitle == Name() || !window.Titles.Contains(Name())))
                                throw new InvalidDataException("No unique visible synthetic row");
                            window.Open=Name();
                            window.Placeholder=false;
                            break;
                        case "lag":
                            window.SelectionLag=command.GetProperty("frames").GetInt32();
                            window.SelectionFrameDelayMs = endurance && command.TryGetProperty("delayMs", out var titleDelay)
                                ? Math.Clamp(titleDelay.GetInt32(), 0, 550) : 0;
                            break;
                        case "historyLag":
                            window.HistoryLag=command.GetProperty("frames").GetInt32();
                            window.StaleFrameDelayMs = (endurance || msaa != null) && command.TryGetProperty("delayMs",out var delayMs)
                                ? Math.Clamp(delayMs.GetInt32(),0,550) : 0;
                            break;
                        case "staleTranscript":
                        {
                            if (endurance) throw new InvalidDataException();
                            var old = command.GetProperty("previous").GetString()!;
                            if (!window.Titles.Contains(Name()) || !window.Titles.Contains(old))
                                throw new InvalidDataException();
                            window.Open = Name();
                            window.RenderPreviousPane(old, command.GetProperty("frames").GetInt32());
                            driver.Poll();
                            break;
                        }
                        case "failSelection": window.FailSelection=Name(); break;
                        case "busy": window.RejectFocus=command.GetProperty("value").GetBoolean(); break;
                        case "delayInput": window.FocusLossAtClaim=command.GetProperty("value").GetBoolean(); break;
                        case "idle": window.Idle=command.GetProperty("value").GetBoolean(); break;
                        case "cut":
                        {
                            // Simulate a process disappearing at the two non-atomic UI
                            // boundaries. Keep the fake client's drafts and conversation
                            // intact across the lifetime of the test worker.
                            string stage = command.GetProperty("stage").GetString()!;
                            if (!endurance && (stage is not ("core-clicked" or "tray-clicked" or "receipt-held") || msaa is null ||
                                Environment.GetEnvironmentVariable("DSL_SYNTHETIC_EXIT") != "1"))
                                throw new InvalidDataException();
                            if (endurance && (stage == "tray-clicked" || stage == "receipt-held")) throw new InvalidDataException();
                            int sequence = command.GetProperty("sequence").GetInt32();
                            string marker = Path.Combine(dir, "fixture-cut-" + sequence);
                            void AtBoundary()
                            {
                                window.OnType = window.AfterInvoke = null;
                                if (stage.StartsWith("worker-"))
                                {
                                    window.Save(state);
                                    File.WriteAllText(drafts, Wire.Encode(window.Drafts));
                                    File.WriteAllText(marker, Wire.Encode(new { stage, switches=window.Switches,
                                        clicks=window.Clicks.Count, inputs=window.KeyboardBatches }));
                                    Environment.Exit(73);
                                }
                                else
                                {
                                    if (endurance) File.WriteAllText(marker, stage);
                                    else
                                    {
                                        // A real chat window survives both tray children. Persist its
                                        // independent transcript, but not the worker's receipt.
                                        window.Save(state);
                                        var snapshot = Wire.Encode(new { stage, inputs = window.KeyboardBatches,
                                            clicks = window.Clicks.Count, target = window.Clicks.Last().Title,
                                            text = window.Clicks.Last().Text });
                                        File.WriteAllText(marker + ".tmp", snapshot);
                                        File.Move(marker + ".tmp", marker);
                                    }
                                    // The isolated slow-receipt probe holds a real call
                                    // through both the idle and the execution deadlines.
                                    long stop = Environment.TickCount64 + (stage == "receipt-held" ? 34000 : 8000);
                                    while (!File.Exists(marker + ".continue"))
                                    {
                                        if (Environment.TickCount64 > stop)
                                            throw new InvalidOperationException("Missing test acknowledgement");
                                        Thread.Sleep(20);
                                    }
                                    // Simulate the worker exiting immediately after the Core, before
                                    // it could persist the receipt. Only this isolated process exits.
                                    if (stage == "tray-clicked") Environment.Exit(73);
                                }
                            }
                            if (stage is "worker-typed" or "core-typed") window.OnType = AtBoundary;
                            else if (stage is "worker-clicked" or "core-clicked" or "tray-clicked" or "receipt-held") window.AfterInvoke = AtBoundary;
                            else throw new InvalidDataException();
                            window.RejectFocus = false;
                            break;
                        }
                        case "block":
                            if (!endurance) throw new InvalidDataException();
                            Thread.Sleep(Math.Clamp(command.GetProperty("ms").GetInt32(),0,5000)); break;
                        case "interrupt": window.InterruptAfterClick=Name(); break;
                        case "sidebarReady" when endurance:
                            window.IncompleteSidebar = !command.GetProperty("value").GetBoolean();
                            window.Placeholder = window.IncompleteSidebar &&
                                command.TryGetProperty("blank", out var blank) && blank.GetBoolean();
                            driver.Poll();
                            break;
                        case "hide": window.Hide=Name(); break;
                        case "showRows":
                            if (!emptyStart) throw new InvalidDataException();
                            window.Hide = command.TryGetProperty("hidden", out var h) ? h.GetString() : null;
                            window.DuplicateTitle = command.TryGetProperty("duplicate", out var dup) ? dup.GetString() : null;
                            window.HideAll = false;
                            driver.Poll();
                            break;
                        case "minimize": window.Minimized=true; break;
                        case "restore": window.Minimized=false; break;
                        case "historyFrames" when endurance || msaa != null:
                            var (flat, wrapped) = msaa?.DrainHistoryFrames() ?? window.DrainHistoryFrames();
                            return Wire.Encode(new { flat, wrapped, captures = msaa?.Captures ?? 0 });
                        case "state": break;
                        case "quit": window.Save(state); break;
                        default: throw new InvalidDataException();
                    }
                    if (endurance)
                    {
                        var titles=window.Titles;
                        return Wire.Encode(new { open=window.Open,switches=window.Switches,window.FailedSelections,
                            clicks=window.Clicks.Count,inputs=window.KeyboardBatches,pending=db.Pending().Count,
                            heap=GC.GetTotalMemory(false),memory=Environment.WorkingSet,
                            msaa=msaa == null ? null : new { msaa.Captures, msaa.Objects, msaa.MaxNodes, msaa.MaxCaptureMs, msaa.StaleSkips, msaa.SkipsByFrame },
                            counts=titles.Select(window.OutgoingCount).ToArray(),recent=titles.Select(window.RecentOut).ToArray() });
                    }
                    return Wire.Encode(new {
                        open = window.Open, switches=window.Switches, minimized=window.Minimized,
                        emptyPane=window.Placeholder,
                        clicks=window.Clicks.Select(c=>new {title=c.Title,text=c.Text}).ToArray(),
                        replies=new[]{"Alice","Bob","Cara"}.ToDictionary(t=>t,window.Outgoing),
                        inputs=window.KeyboardBatches,
                        pending=db.Pending().Count,
                    });
                },quit.Token);
                Console.WriteLine(result);
                if (op == "quit") break;
            }
        }
        finally
        {
            quit.Cancel();
            try { await pipe; } catch (OperationCanceledException) { }
        }
    }
}
