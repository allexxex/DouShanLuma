using System.Runtime.InteropServices;

namespace DouShanLuma.Agent;

// Thrown only before the single native input call. An empty or stale draft
// after any other failure is never permission to replay the keyboard batch.
internal sealed class FocusLostBeforeInput() : Guard("visible_editor_not_focused");

internal static class UnicodeInput
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Input
    {
        public uint Kind;
        public InputData Data;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputData
    {
        [FieldOffset(0)] public KeyInput Key;
        [FieldOffset(0)] public MouseInput Mouse;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KeyInput
    {
        public ushort VirtualKey, Character;
        public uint Flags, Time;
        public nuint ExtraInfo;
    }

    // The native input union is sized by MOUSEINPUT on 64-bit Windows.
    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        public int X, Y;
        public uint Data, Flags, Time;
        public nuint ExtraInfo;
    }

    [DllImport("user32.dll")]
    private static extern uint SendInput(uint count, Input[] inputs, int size);

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int key);

    public static void Type(string text, Action claim, Func<bool> focused)
    {
        foreach (int modifier in new[] { 0x10, 0x11, 0x12, 0x5B, 0x5C })
            if ((GetAsyncKeyState(modifier) & 0x8000) != 0)
                throw new Guard("visible_keyboard_busy");
        const uint keyInput = 1, unicode = 4, keyUp = 2;
        var inputs = new Input[text.Length * 2];
        for (int i = 0; i < text.Length; i++)
        {
            inputs[i * 2] = new() { Kind = keyInput, Data = new() { Key = new() { Character = text[i], Flags = unicode } } };
            inputs[i * 2 + 1] = new() { Kind = keyInput, Data = new() { Key = new() { Character = text[i], Flags = unicode | keyUp } } };
        }
        if (!focused()) throw new Guard("visible_editor_not_focused");
        claim();
        if (!focused()) throw new FocusLostBeforeInput();
        if (SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<Input>()) != inputs.Length)
            throw new Guard("visible_keyboard_write_incomplete");
    }
}
