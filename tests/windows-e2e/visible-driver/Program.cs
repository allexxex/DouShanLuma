using System.Reflection;
using System.Drawing;
using Accessibility;
using DouShanLuma.Agent;
using Node = DouShanLuma.Agent.MsaaSnapshot.Node;

if (args is ["--msaa-window"])
{
    NativeAccessibleTests.Run();
    return;
}

if (args is ["--capacity"])
{
    VisibleCapacityTests.Run();
    return;
}

if (args is ["--routing-edge"] or ["--routing-msaa"])
{
    VisibleReliabilityTests.RoutingEdges(args[0] == "--routing-msaa");
    return;
}

if (args is ["--withdrawal-burst"])
{
    VisibleReliabilityTests.WithdrawalBurst();
    VisibleReliabilityTests.WithdrawalBurst(native: true);
    return;
}

if (args is ["--resilience"])
{
    VisibleReliabilityTests.Run();
    return;
}

if (args is ["--supervised-core"])
{
    await SupervisedCoreProbe.Run();
    return;
}

if (args is ["--watchdog-test"])
{
    await SupervisorProbe.Run();
    return;
}

if (args is ["--probe-child", var kind, var behavior])
{
    await SupervisorProbe.Child(kind, behavior);
    return;
}

if (args is ["--keyboard-fixture"])
{
    LocalKeyboardFixture.Run();
    return;
}

if (args is ["--presence-only"] or ["--resume-only"] or ["--sample-only"] or ["--sample-with-minimized"])
{
    try
    {
        PassiveBindingCheck.Run(compareIds: args[0] == "--resume-only",
            sample: args[0] is "--sample-only" or "--sample-with-minimized",
            includeMinimized: args[0] == "--sample-with-minimized");
    }
    catch (Exception e)
    {
        // Do not log a stack, paths, captions, text or any raw database errors.
        string reason = e is Guard g && System.Text.RegularExpressions.Regex.IsMatch(g.Message, @"\A[a-z_]{1,64}\z")
            ? g.Message : "passive_check_unavailable";
        Console.Error.WriteLine(Wire.Encode(new { reason }));
        Environment.ExitCode = 2;
    }
    return;
}

if (args is ["--focus-only"])
{
    LiveFocusCheck.Run();
    return;
}

if (args is ["--pipe-fixture"])
{
    await VisiblePipeFixture.Run();
    return;
}

TrayPolicyTests.Run();
NativeBatchTests.Run();
Check(PassiveBindingCheck.Classify("Alice", "Alice") == "exact"
    && PassiveBindingCheck.Classify("Alice", " ＡliCE\u200b") == "different_format"
    && PassiveBindingCheck.Classify("Alice", "Alice replied") == "other"
    && PassiveBindingCheck.Classify("Alice", "Bob") == "other",
    "Passive classification must not accept a look-alike as an exact label.");

Check(VisibleChatDriver.ResumeAfter(["a", "b"], ["a", "b", "b"]) == 2,
    "A new repeated body follows the existing checkpoint.");
Check(VisibleChatDriver.ResumeAfter(["a", "b"], ["a", "b"]) == 2,
    "Restarting on the same history produces no new messages.");
Reject(() => VisibleChatDriver.ResumeAfter(["a", "b"], ["a", "b", "a", "b"]),
    "visible_history_ambiguous");
Reject(() => VisibleChatDriver.ResumeAfter(["a", "b"], ["c", "d"]), "visible_history_gap");

Check(ChatDriver.ScanAfter(4000, 0) == 0 && ChatDriver.ScanAfter(4000, 3999) == 0
    && ChatDriver.ScanAfter(4000, 4000) == 0 && ChatDriver.ScanAfter(4000, 4950) == 5300
    && ChatDriver.ScanAfter(4000, 11950) == 12000 && ChatDriver.ScanAfter(4000, 22000) == 12000,
    "A native receipt must defer scans only briefly and never delay a subsequent pending scan");
Check(ChatDriver.FirstUnread(["read", "a", "b", "late"], 2, "b") == 1,
    "An arrival racing the first selection must not displace the first unread message.");
Check(ChatDriver.FirstUnread(["read", "a", "b"], 2, null) == 1,
    "Profiles with only an unread count must still work.");
Reject(() => ChatDriver.FirstUnread(["a", "late"], 1, "missing"), "unread_history_gap");
Reject(() => ChatDriver.FirstUnread(["a", "late"], 2, "a"), "unread_history_gap");
var badgeDir = Directory.CreateTempSubdirectory("dsl-unread-test-");
try
{
    using (var old = new Microsoft.Data.Sqlite.SqliteConnection(
        new Microsoft.Data.Sqlite.SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(badgeDir.FullName, "agent.sqlite"), Pooling = false
        }.ToString()))
    {
        old.Open();
        using var cmd = old.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE cursors(account TEXT,conv TEXT,last TEXT,unread INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(account,conv));
            INSERT INTO cursors VALUES('bot','A','saved',0);
            """;
        cmd.ExecuteNonQuery();
    }
    using (var db = new Ledger(badgeDir.FullName))
    {
        Check(db.Cursor("bot","A").Last == "saved", "Upgrading must retain old cursors.");
        db.RememberUnread("bot","B",2,"b");
    }
    using (var db = new Ledger(badgeDir.FullName))
    {
        db.RememberUnread("bot","B",1,"late");
        Check(db.UnreadTail("bot","B") == "b" && db.Cursor("bot","B").Unread == 2,
            "The original unread boundary must survive restart and badge reset.");
        db.Snapshot("bot","B","late",[]);
        Check(db.UnreadTail("bot","B") == null && db.Cursor("bot","B").Unread == 0,
            "Only a committed snapshot consumes the badge boundary.");
    }
}
finally { badgeDir.Delete(true); }
Console.WriteLine("PASS first unread burst, late arrival, old-schema migration and persistent selection boundary");

var nodes = new List<Node>();
Node Add(int role, Node? parent = null, string? text = null, Rectangle? bounds = null)
{
    var labels = new Dictionary<string, string>();
    if (text != null)
        labels["name"] = VisibleChatDriver.Hash(text);
    var accessible = DispatchProxy.Create<IAccessible, AccessibleLabel>();
    ((AccessibleLabel)(object)accessible).Label = text;
    ((AccessibleLabel)(object)accessible).Bounds = bounds ?? new Rectangle(0, 0, 800, 650);
    var node = new Node(nodes.Count, parent?.Index, role, 0, labels) { Element = accessible };
    nodes.Add(node);
    return node;
}
bool Matches(Node n) => n.Identifiers.GetValueOrDefault("name") == VisibleChatDriver.Hash("Test");
ILookup<int, Node> Tree() => nodes.ToLookup(n => n.ParentIndex ?? -1);

var header = Add(20);
var content = Add(20, header);
var avatar = Add(20, content);
Add(40, avatar);
var title = Add(20, content);
Add(41, title, "Test");
var badge = Add(20, content);
Check(VisibleChatLayout.HeaderMatches(Tree(), header, Matches), "An ordinary title is recognized.");
var badgeWrapper = Add(20, badge);
Add(41, badgeWrapper, "3");
Check(VisibleChatLayout.HeaderMatches(Tree(), header, Matches),
    "A nested flame level preserves the same chat title.");
Add(41, badge, "Different chat");
Check(!VisibleChatLayout.HeaderMatches(Tree(), header, Matches),
    "An additional arbitrary title fails the header check.");

var card = Add(20);
var cardContent = Add(20, card);
Add(41, cardContent, "暂不支持该消息类型展示");
Add(41, cardContent, "请到抖音手机端查看");
Check(VisibleChatLayout.UnsupportedCard(Tree(), card), "The application placeholder is recognized.");
var receipt = Add(20, card);
Add(40, receipt);
var readLabel = Add(41, receipt, "已读");
Check(VisibleChatLayout.UnsupportedCard(Tree(), card),
    "A placeholder with the client's read receipt does not interrupt text continuity.");
((AccessibleLabel)(object)readLabel.Element!).Label = "Other message";
Check(!VisibleChatLayout.UnsupportedCard(Tree(), card),
    "An arbitrary second branch cannot be skipped as a receipt.");
((AccessibleLabel)(object)readLabel.Element!).Label = "已读";
Add(40, cardContent);
Check(!VisibleChatLayout.UnsupportedCard(Tree(), card),
    "A different message structure remains unsupported.");

nodes.Clear();
var pane = Add(20);
header = Add(20, pane);
content = Add(20, header);
avatar = Add(20, content);
Add(40, avatar);
title = Add(20, content);
Add(41, title, "Test");
Add(20, content);
Add(40, pane);
var chatContent = Add(20, pane);
var viewport = Add(20, chatContent);
var history = Add(20, viewport);
Node Body(Node row, string text, Rectangle bounds)
{
    var wrapper = row;
    for (int i = 0; i < 5; i++)
        wrapper = Add(20, wrapper);
    return Add(41, wrapper, text, bounds);
}
(Node Avatar, Node Text) Bubble(string text, bool outgoing, int top)
{
    var row = Add(20, history);
    var ownAvatar = Add(20, row);
    var icon = Add(40, ownAvatar, bounds: new Rectangle(outgoing ? 740 : 10, top, 32, 32));
    var textNode = Body(row, text, new Rectangle(outgoing ? 400 : 60, top, outgoing ? 300 : 100, 20));
    return (icon, textNode);
}
var consecutive = Add(20, history);
var latest = Body(consecutive, "new", new Rectangle(60, 560, 160, 20));
Add(41, history, "separator");
var previousBubble = Bubble("previous", false, 520);
card = Add(20, history);
cardContent = Add(20, card);
Add(41, cardContent, "暂不支持该消息类型展示");
Add(41, cardContent, "请到抖音手机端查看");
receipt = Add(20, card);
Add(40, receipt);
Add(41, receipt, "已读");
Bubble("anchor", true, 440);
var read = VisibleChatDriver.Read(new(nodes.Count, false, false, nodes), "Test");
Check(read.SequenceEqual(new VisibleBubble[] { new(true, "anchor"), new(false, "previous"), new(false, "new") }),
    "A consecutive message inherits the nearby older bubble's confirmed sender across a read card.");
Check(VisibleChatDriver.ResumeAfter(read.Take(2).Select(m => m.Fingerprint()).ToArray(),
    read.Select(m => m.Fingerprint()).ToArray()) == 2, "Only the new consecutive message follows the checkpoint.");
((AccessibleLabel)(object)latest.Element!).Bounds = new Rectangle(120, 560, 160, 20);
Check(VisibleChatDriver.Read(new(nodes.Count, false, false, nodes), "Test").Length == 0,
    "An unaligned avatar-less branch cannot acquire another message's sender.");
((AccessibleLabel)(object)latest.Element!).Bounds = new Rectangle(60, 610, 160, 20);
Check(VisibleChatDriver.Read(new(nodes.Count, false, false, nodes), "Test").Length == 0,
    "A distant avatar-less branch cannot acquire another message's sender.");
((AccessibleLabel)(object)latest.Element!).Bounds = new Rectangle(540, 560, 160, 20);
((AccessibleLabel)(object)previousBubble.Text.Element!).Bounds = new Rectangle(400, 520, 300, 20);
((AccessibleLabel)(object)previousBubble.Avatar.Element!).Bounds = new Rectangle(740, 520, 32, 32);
read = VisibleChatDriver.Read(new(nodes.Count, false, false, nodes), "Test");
Check(read.Length == 3 && read.All(m => m.Outgoing),
    "An outgoing continuation uses right-edge alignment and stays outgoing.");
Console.WriteLine("PASS checkpoint continuity, repeated text, flame badge, read card and consecutive sender validation");

// 1.1.36.0 may expose one extra single-child group around every message
// after re-opening a conversation. Use the observed 150% geometry scaled to
// the test pane. No real names, body text, identifiers or screen coordinates.
int boundary = history.Index + 1;
void ResetHistory() => nodes.RemoveRange(boundary, nodes.Count - boundary);
Node Entry(int depth)
{
    var entry = Add(20, history);
    for (int i = 0; i < depth; i++) entry = Add(20, entry);
    return entry;
}
void CapturedBubble(bool outgoing, string text, int top, int depth, string? status = null, bool extra = false)
{
    var row = Entry(depth);
    Add(40, Add(34, Add(20, Add(20, row))), bounds: new(outgoing ? 707 : 16, top - 7, 36, 36));
    Body(row, text, new Rectangle(outgoing ? 358 : 74, top, outgoing ? 327 : 114, 24));
    if (extra) Add(41, row, "unknown");
    if (status == null) return;
    var meta = Add(20, row);
    Add(40, meta, bounds: new(615, top + 28, 20, 20));
    Add(41, meta, status, new(637, top + 30, 24, 17));
}
VisibleBubble[] ParseHistory() => VisibleChatDriver.Read(new(nodes.Count, false, false, nodes), "Test");
var verified = new VisibleBubble[] { new(true, "A"), new(false, "1"), new(false, "2"),
    new(false, "same"), new(false, "same"), new(false, "3"), new(true, "B") };
foreach (int depth in new[] { 0, 1 })
{
    ResetHistory();
    CapturedBubble(true, "B", 546, depth, "已读");
    Add(41, history, "time");
    CapturedBubble(false, "3", 488, depth);
    Body(Entry(depth), "same", new Rectangle(74, 398, 34, 24));
    Add(41, history, "time");
    CapturedBubble(false, "same", 354, depth);
    Body(Entry(depth), "2", new Rectangle(74, 264, 148, 24));
    Add(41, history, "time");
    CapturedBubble(false, "1", 220, depth);
    var placeholder = Add(20, Add(20, Entry(depth)));
    Add(41, Add(20, placeholder), "暂不支持该消息类型展示");
    Add(41, Add(20, placeholder), "请到抖音手机端查看");
    Add(41, history, "time");
    CapturedBubble(true, "A", 40, depth);
    Check(ParseHistory().SequenceEqual(verified), "Both history layouts must yield identical ordered fingerprints.");
}
CapturedBubble(false, "offscreen", -54, 1);
Check(ParseHistory().SequenceEqual(verified), "An offscreen wrapped bubble cannot enter the checkpoint.");
ResetHistory();
CapturedBubble(true, "failed", 480, 1, "发送失败");
CapturedBubble(false, "original", 410, 0);
Check(ParseHistory() is [{ Outgoing: false }, { Outgoing: true, Failed: true }],
    "Mixed layouts retain outgoing failure metadata.");
ResetHistory();
CapturedBubble(false, "extra", 460, 1, extra: true);
Check(ParseHistory().Length == 0, "Unknown branches in a wrapped row stop the read.");
ResetHistory();
CapturedBubble(false, "unknown", 460, 2);
Check(ParseHistory().Length == 0, "A second outer group is never peeled.");
Reject(() => VisibleChatDriver.ReadForCheckpoint(new(nodes.Count, false, false, nodes), "Test"),
    "visible_history_layout_unconfirmed");
ResetHistory();
CapturedBubble(false, "only one", 400, 1);
Reject(() => VisibleChatDriver.ReadForCheckpoint(new(nodes.Count, false, false, nodes), "Test"),
    "visible_history_too_short");
ResetHistory();
Body(Entry(1), "uncertain", new Rectangle(260, 460, 34, 24));
CapturedBubble(false, "older", 416, 1);
Check(ParseHistory().Length == 0, "A wrapped continuation still needs unambiguous sender alignment.");
Console.WriteLine("PASS flat and wrapped private messages, consecutive duplicates, metadata and unsafe structures");
// The client renders a withdrawn message as a centered one-label group.
// Keep exactly the surrounding bubbles and preserve their original sender order.
const string noticeText = "\"Test\" 撤回了一条消息";
Node RecallRow(string label = noticeText, int x = 320, int y = 421)
{
    var group = Add(20, history, bounds: new Rectangle(48, y + 1, 694, 17));
    Add(41, group, label, new Rectangle(x, y, 150, 18));
    return group;
}
foreach (int depth in new[] { 0, 1 })
{
    ResetHistory();
    CapturedBubble(false, "3", 462, depth);
    RecallRow();
    Body(Entry(depth), "2", new Rectangle(74, 386, 102, 24));
    Add(41, history, "time");
    CapturedBubble(false, "1", 342, depth);
    CapturedBubble(true, "prior", 260, depth);
    CapturedBubble(false, "before", 210, depth);
    var burst = ParseHistory();
    Check(burst.SequenceEqual(new VisibleBubble[] { new(false, "before"), new(true, "prior"),
        new(false, "1"), new(false, "2"), new(false, "3") }),
        "A verified withdrawal between a continuation and the next avatar must preserve all three inputs.");
    Check(VisibleChatDriver.ResumeAfter(burst.Take(2).Select(b => b.Fingerprint()).ToArray(),
        burst.Select(b => b.Fingerprint()).ToArray()) == 2, "A withdrawal must not change the previous anchor.");
}
foreach (var invalid in new[] { "other", "extra", "offcenter", "overlap", "changed" })
{
    ResetHistory();
    CapturedBubble(false, "3", 462, 1);
    var group = RecallRow(invalid == "other" ? "\"Else\" 撤回了一条消息" : noticeText,
        invalid == "offcenter" ? 75 : 320, invalid == "overlap" ? 449 : 421);
    if (invalid == "extra") Add(40, group);
    if (invalid == "changed") ((AccessibleLabel)(object)nodes[^1].Element!).Label = "changed";
    CapturedBubble(false, "1", 342, 1);
    Reject(() => VisibleChatDriver.ReadForCheckpoint(new(nodes.Count, false, false, nodes), "Test"),
        "visible_history_layout_unconfirmed");
}
ResetHistory();
CapturedBubble(false, noticeText, 480, 1);
CapturedBubble(false, "ordinary", 400, 1);
Check(ParseHistory() is [_, { Outgoing: false, Text: noticeText }],
    "Lookalike text inside an ordinary bubble remains an input.");
ResetHistory();
Body(Entry(1), "unknown sender", new Rectangle(74, 444, 128, 24));
RecallRow();
CapturedBubble(false, "earlier", 388, 1);
Check(ParseHistory().Length == 0, "Never transfer a sender across a withdrawal.");
Console.WriteLine("PASS private withdrawal separator, three-message burst, unknown layout and sender boundaries");
PassiveResumeTests.Run();
InterruptedTreeTests.Run();
ChatHubTests.Run();
VisibleRoutingTests.Run();
VisibleReliabilityTests.Run();

static void Check(bool condition, string failure)
{
    if (!condition)
        throw new InvalidOperationException(failure);
}

static void Reject(Action action, string reason)
{
    try { action(); }
    catch (Guard e) when (e.Message == reason) { return; }
    throw new InvalidOperationException("Expected guard " + reason);
}
