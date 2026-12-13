using DouShanLuma.Agent;

internal static class NativeBatchTests
{
    public static void Run()
    {
        static void Require(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }

        int dirty = 1;
        Require(ChatDriver.ConsumeChange(ref dirty, 180, 0) && dirty == 0, "Ordinary event delayed");
        dirty = 1;
        Require(!ChatDriver.ConsumeChange(ref dirty, 4_202, 4_022)
            && !ChatDriver.ConsumeChange(ref dirty, 4_521, 4_022)
            && dirty == 1, "Post-selection event lost or read before the first reply");
        Require(ChatDriver.ConsumeChange(ref dirty, 4_522, 4_022)
            && !ChatDriver.ConsumeChange(ref dirty, 4_523, 4_022), "Dirty event must be consumed exactly once");

        // The previous pane became due while the new batch was being read.
        // The first scan may yield. Even repeated arrivals cannot keep an
        // unbadged conversation from getting its bounded follow-up.
        Require(!ChatDriver.VisitDue(800, 4_270, 5_453, 5_222)
            && ChatDriver.VisitDue(800, 4_800, 5_453, 5_222)
            && ChatDriver.VisitDue(800, 2_000, 2_001, 2_000)
            && !ChatDriver.VisitDue(800, 799, 799, 0), "Speculative switch was early or starved");

        Require(ChatDriver.ExactId(new("id", "^private-1_editor$", "Edit")) == "private-1_editor"
            && ChatDriver.ExactId(new("name", "^send$")) == null
            && ChatDriver.ExactId(new("id", "^send$\n")) == null
            && ChatDriver.ExactId(new("id", "^send|chat$")) == null
            && ChatDriver.ExactId(new("id", "^send.*$")) == null
            && ChatDriver.ExactId(new("id", "^send(?<key>[AB])$")) == null,
            "Only exact literal AutomationIds may use the combined composer query");
        Console.WriteLine("PASS native reply turn preserves dirty events, bounded revisits and literal selector checks");
    }
}
