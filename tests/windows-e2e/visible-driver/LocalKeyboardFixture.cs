using DouShanLuma.Agent;

// Explicit interactive smoke test of the real UnicodeInput implementation.
// The only eligible destination is this process's own empty WinForms editor.
// No contact, clipboard, network, buttons or commands are used.
internal static class LocalKeyboardFixture
{
    public static void Run()
    {
        string? failure = null;
        bool guardedBefore = false, guardedAfter = false, matched = false;
        int claims = 0;
        var thread = new Thread(() =>
        {
            using var form = new Form
            {
                Text = "DouShanLuma 本机输入自检",
                ClientSize = new Size(420, 88),
                StartPosition = FormStartPosition.CenterScreen
            };
            using var editor = new TextBox { Name = "target", Dock = DockStyle.Top };
            using var other = new TextBox { Name = "unrelated", Dock = DockStyle.Bottom };
            form.Controls.AddRange([editor, other]);
            bool Ready() => !form.IsDisposed && form.Visible && Form.ActiveForm == form
                && Desktop.GetForegroundWindow() == form.Handle && editor.Focused && editor.TextLength == 0;
            form.Shown += async (_,_) =>
            {
                try
                {
                    form.Activate();
                    editor.Focus();
                    // Windows may open a command-line test behind the current
                    // application. Allow time to bring this fixture forward.
                    for (int i = 0; i < 600 && !form.IsDisposed && !Ready(); i++) await Task.Delay(50);
                    if (!Ready()) throw new Guard("fixture_focus_unavailable");

                    // Reject focus loss before claim, then exactly between the
                    // two guards. Both checks must leave the other field empty.
                    if (!other.Focus()) throw new Guard("fixture_control_unavailable");
                    try { UnicodeInput.Type("X", () => claims++, Ready); }
                    catch (Guard e) when (e.Message == "visible_editor_not_focused") { guardedBefore = claims == 0; }
                    if (!editor.Focus() || !Ready()) throw new Guard("fixture_focus_unavailable");
                    try
                    {
                        UnicodeInput.Type("Y", () => { claims++; other.Focus(); }, Ready);
                    }
                    catch (Guard e) when (e.Message == "visible_editor_not_focused") { guardedAfter = claims == 1; }
                    await Task.Delay(80);
                    if (!guardedBefore || !guardedAfter || other.TextLength != 0 || editor.TextLength != 0)
                        throw new Guard("fixture_wrong_field");
                    if (!editor.Focus() || !Ready()) throw new Guard("fixture_focus_unavailable");
                    const string sample = "DSL-本机输入 123，消息✅🌙";
                    UnicodeInput.Type(sample, () => claims++, Ready);
                    for (int i=0; i<30 && editor.Text != sample; i++) await Task.Delay(40);
                    await Task.Delay(100);
                    matched = editor.Text == sample && other.TextLength == 0 && claims == 2;
                    if (!matched) throw new Guard("fixture_content_unconfirmed");
                }
                catch (Exception e) { failure = e is Guard ? e.Message : e.GetType().Name; }
                finally { if (!form.IsDisposed) form.Close(); }
            };
            Application.Run(form);
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join();
        Console.WriteLine(Wire.Encode(new { suite = "isolated_winforms_keyboard", matched, guardedBefore,
            guardedAfter, sends = 0, failure, finished = DateTimeOffset.UtcNow }));
        if (failure != null || !matched) Environment.ExitCode = 1;
    }
}
