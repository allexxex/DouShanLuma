using System.Diagnostics;
using DouShanLuma.Agent;
using VirtualChatWindow = ChatHubTests.VirtualChatWindow;

internal static class VisibleCapacityTests
{
    private static void Require(bool ok, string message)
    {
        if (!ok) throw new InvalidOperationException(message);
    }

    // One interactive pane, 24 bound routes. Each cohort includes one
    // inaccessible row and one temporarily failing default action.
    public static void Run()
    {
        var dir = Directory.CreateTempSubdirectory("dsl-capacity-");
        try
        {
            using var db = new Ledger(dir.FullName);
            var desktop = new VirtualChatWindow { VisibleLimit = 16 };
            for (char letter = 'C'; letter <= 'X'; ++letter)
                desktop.AddContact(letter + " chat", letter.ToString());
            string[] names = desktop.Titles;
            Require(names.Length == 24, "Wrong number of contacts");
            new VisibleChatSettings([], "new").Save(dir.FullName, names.Select(name =>
                new VisibleChatProfile("fixture", name[..1].ToLowerInvariant(), name, "anchor-" + name[..1], true, true)).ToArray());
            VisibleChatHub OpenHub() => new(dir.FullName, null, db, desktop);
            var hub = OpenHub();
            VisiblePipeFixture.Bind(hub, desktop);
            var seen = new HashSet<string>();
            var routes = new Dictionary<string,string>();
            var rng = new Random(1212);
            var measured = Stopwatch.StartNew();
            int repeats=0, restarted=0, forwarded=0, recovered=0, attempts=0;
            void Restart()
            {
                hub = OpenHub();
                ++restarted;
            }
            for (int batch = 1; batch <= 8; ++batch)
            {
                var expected = names.ToDictionary(name => name, name => new[] { batch + "/" + name, "相同预览" });
                var received = names.ToDictionary(name => name, _ => new Queue<Incoming>());
                var shuffled = names.OrderBy(_ => rng.Next()).ToArray();
                string hidden = shuffled[0], failing = shuffled[1];
                desktop.Open = shuffled[2];
                desktop.Hide = hidden;
                desktop.FailSelection = failing;
                foreach (string name in shuffled)
                    foreach (var body in expected[name]) desktop.Append(name, body);

                void Read()
                {
                    desktop.TimeOffset += 1000;
                    ++attempts;
                    hub.Poll();
                    foreach(var e in db.Pending())
                    {
                        Require(seen.Add(e.NativeId), "Duplicate inbound identity");
                        Require(e.Contact == e.Name[..1].ToLowerInvariant(), "Sender alias changed");
                        if (routes.TryGetValue(e.Name, out var conversation))
                            Require(conversation == e.Conversation,"Conversation changed");
                        else routes.Add(e.Name,e.Conversation);
                        Require(!e.LaterOutgoingVisible && !e.ReceiveOnly, "Unexpectedly suppressed");
                        var queue = received[e.Name];
                        Require(queue.Count < 2 && expected[e.Name][queue.Count] == e.Text,"Unexpected text, order or recipient");
                        queue.Enqueue(e);
                        db.Ack(e.Account, e.Conversation, e.NativeId);
                    }
                }
                for (int step = 0; step < 50 && received.Values.Sum(q => q.Count) < 44; ++step)
                {
                    if (step == 5) Restart();
                    Read();
                }
                Require(received.All(p => p.Value.Count == (p.Key == hidden || p.Key == failing ? 0 : 2)),
                    "An unavailable contact held up a reachable one");
                desktop.Hide = null;
                desktop.FailSelection = null;
                for (int step = 0; step < 45 && received.Values.Sum(q => q.Count) < 48; ++step) Read();
                Require(received.All(p => p.Value.Count == 2), "A returning route was skipped");
                recovered += 2;
                Restart();

                for(int turn=0;turn<2;++turn)
                {
                    foreach (string name in names.OrderBy(_=>rng.Next()))
                    {
                        var e = received[name].Dequeue();
                        long id = ++forwarded;
                        var job = new Job(id,e.Account,e.Contact,e.Conversation,e.NativeId,"已收 " + name + " " + id);
                        if (id % 11 == 0) desktop.Open = shuffled[(Array.IndexOf(shuffled,name) + 1)%names.Length];
                        var result = hub.Execute(job,false);
                        Require(result.State == "sent", $"Unconfirmed job {id} at {name}, {result.State} {result.Reason}");
                        Require(!db.OwnsDraft(job),"Completed send still owns a draft marker");
                        Require(desktop.Clicks.Count==forwarded && desktop.Clicks[^1] == (name,job.Text),"Cross-delivery or duplicate click");
                        if (id % 13 == 0)
                        {
                            Restart();
                            Require(hub.Execute(job,false).State=="sent" && desktop.Clicks.Count == forwarded,
                                "A retried job was clicked again after reopening the hub");
                            ++repeats;
                        }
                    }
                }
                Require(db.Pending().Count == 0,"Replayed input");
            }
            Require(seen.Count==384 && forwarded==seen.Count && desktop.KeyboardBatches==forwarded && routes.Count==24,
                "Incorrect totals");
            Console.WriteLine(Wire.Encode(new {
                suite="24 visible synthetic private senders", simultaneous=24, batches=8,
                isolated=true, singleLogin=true, simulatedClock=true,
                received=seen.Count, confirmed=forwarded, keyboardBatches=desktop.KeyboardBatches, clicks=desktop.Clicks.Count,
                switches=desktop.Switches, restoredContacts=recovered, hubReopens=restarted, retriedJobs=repeats,
                polls=attempts, durationMs=measured.ElapsedMilliseconds
            }));
        }
        finally { dir.Delete(true); }
    }
}
