/*
 * CertiFried Studio: MIDI and game controller helper (Studio 0.2.15).
 *
 * Built with the .NET Framework C# compiler by scripts/build-input-helper.ps1 and started by src/main/input-helper.js only
 * when the streamer turns on MIDI or game controllers in Studio. It uses Windows' own winmm.dll (MIDI in and out, older
 * joysticks and pads) and xinput1_4.dll (Xbox-style controllers). It makes no network connections and writes no files.
 *
 * Why a helper: winmm calls MIDI input back on its own thread, and midiInClose waits for that thread. Calling back into
 * Node from there could deadlock, so the callback only queues the message and a writer thread prints it.
 *
 * Protocol: one JSON object per line on stdin, one per line on stdout.
 *   { id, op: 'midi.list' }                → { id, ok, inputs: [{ index, name }], outputs: [{ index, name }] }
 *   { id, op: 'midi.open', names: [..] }   opens the inputs with these names (and closes the others)
 *                                          → { id, ok, opened: [name], missing: [name] }
 *   { id, op: 'midi.send', device, bytes } → { id, ok }   1-3 bytes: a short message; F0 ... F7: system exclusive (max 1024)
 *   { id, op: 'pad.list' }                 → { id, ok, pads: [{ id, name }] }   id: 'xinput:<0-3>' | 'joy:<0-15>'
 *   { id, op: 'pad.watch', on }            → { id, ok }   polls 60 times a second while on
 *   events: { type: 'ready' } | { type: 'midi', device, bytes: [status, d1, d2] }
 *           | { type: 'pad', pad, name, control, down }  control: A B X Y LB RB LT RT Back Start LS RS Up Down Left Right
 *             LS_Up ... RS_Right (sticks past 60%), or B1-B32, POV_Up/Right/Down/Left, X+ X- Y+ Y- Z+ Z- R+ R- U+ U- V+ V-
 *           | { type: 'log', message }
 * Errors: { id, ok: false, error: code, message }. Codes: not_found, bad_params, failed.
 */
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

public static class InputHelper {
    static readonly object OutLock = new object();
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly BlockingCollection<Dictionary<string, object>> Outbox = new BlockingCollection<Dictionary<string, object>>(4096);

    // ── winmm MIDI ──────────────────────────────────────────────────────────────────────────
    const int CALLBACK_FUNCTION = 0x30000;
    const int MIM_DATA = 0x3C3;
    const int MHDR_DONE = 1;
    delegate void MidiInProc(IntPtr h, int msg, IntPtr inst, IntPtr p1, IntPtr p2);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct MIDIINCAPS { public ushort wMid, wPid; public uint vDriverVersion; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szPname; public uint dwSupport; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct MIDIOUTCAPS { public ushort wMid, wPid; public uint vDriverVersion; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szPname; public ushort wTechnology, wVoices, wNotes, wChannelMask; public uint dwSupport; }
    [StructLayout(LayoutKind.Sequential)]
    struct MIDIHDR { public IntPtr lpData; public uint dwBufferLength, dwBytesRecorded; public IntPtr dwUser; public uint dwFlags; public IntPtr lpNext, reserved; public uint dwOffset;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 8)] public IntPtr[] dwReserved; }

    [DllImport("winmm.dll")] static extern uint midiInGetNumDevs();
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)] static extern int midiInGetDevCapsW(UIntPtr id, out MIDIINCAPS caps, uint size);
    [DllImport("winmm.dll")] static extern int midiInOpen(out IntPtr h, uint id, MidiInProc cb, IntPtr inst, int flags);
    [DllImport("winmm.dll")] static extern int midiInStart(IntPtr h);
    [DllImport("winmm.dll")] static extern int midiInStop(IntPtr h);
    [DllImport("winmm.dll")] static extern int midiInClose(IntPtr h);
    [DllImport("winmm.dll")] static extern uint midiOutGetNumDevs();
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)] static extern int midiOutGetDevCapsW(UIntPtr id, out MIDIOUTCAPS caps, uint size);
    [DllImport("winmm.dll")] static extern int midiOutOpen(out IntPtr h, uint id, IntPtr cb, IntPtr inst, int flags);
    [DllImport("winmm.dll")] static extern int midiOutShortMsg(IntPtr h, uint msg);
    [DllImport("winmm.dll")] static extern int midiOutPrepareHeader(IntPtr h, IntPtr hdr, uint size);
    [DllImport("winmm.dll")] static extern int midiOutUnprepareHeader(IntPtr h, IntPtr hdr, uint size);
    [DllImport("winmm.dll")] static extern int midiOutLongMsg(IntPtr h, IntPtr hdr, uint size);
    [DllImport("winmm.dll")] static extern int midiOutClose(IntPtr h);

    class OpenIn { public IntPtr Handle; public string Name; public MidiInProc Proc; }
    static readonly Dictionary<string, OpenIn> Inputs = new Dictionary<string, OpenIn>(StringComparer.OrdinalIgnoreCase);
    static readonly Dictionary<string, IntPtr> Outputs = new Dictionary<string, IntPtr>(StringComparer.OrdinalIgnoreCase);
    static readonly object MidiLock = new object();

    static List<string> InNames() {
        var list = new List<string>();
        uint n = midiInGetNumDevs();
        for (uint i = 0; i < n; i++) {
            MIDIINCAPS c;
            list.Add(midiInGetDevCapsW(new UIntPtr(i), out c, (uint)Marshal.SizeOf(typeof(MIDIINCAPS))) == 0 ? c.szPname : null);
        }
        return list;
    }
    static List<string> OutNames() {
        var list = new List<string>();
        uint n = midiOutGetNumDevs();
        for (uint i = 0; i < n; i++) {
            MIDIOUTCAPS c;
            list.Add(midiOutGetDevCapsW(new UIntPtr(i), out c, (uint)Marshal.SizeOf(typeof(MIDIOUTCAPS))) == 0 ? c.szPname : null);
        }
        return list;
    }
    static List<object> Named(List<string> names) {
        var o = new List<object>();
        for (int i = 0; i < names.Count; i++) if (names[i] != null) o.Add(Obj("index", i, "name", names[i]));
        return o;
    }

    static void CloseInput(OpenIn x) {
        try { midiInStop(x.Handle); } catch { }
        try { midiInClose(x.Handle); } catch { }
    }

    static Dictionary<string, object> MidiOpen(List<string> wanted) {
        lock (MidiLock) {
            var want = new HashSet<string>(wanted, StringComparer.OrdinalIgnoreCase);
            foreach (var k in Inputs.Keys.ToList()) if (!want.Contains(k)) { CloseInput(Inputs[k]); Inputs.Remove(k); }
            var names = InNames();
            var opened = new List<object>();
            var missing = new List<object>();
            foreach (var w in want) {
                if (Inputs.ContainsKey(w)) { opened.Add(w); continue; }
                int idx = names.FindIndex(n => n != null && string.Equals(n, w, StringComparison.OrdinalIgnoreCase));
                if (idx < 0) { missing.Add(w); continue; }
                var x = new OpenIn { Name = names[idx] };
                string dev = x.Name;
                x.Proc = (h, msg, inst, p1, p2) => {
                    if (msg != MIM_DATA) return;
                    long v = p1.ToInt64();
                    int status = (int)(v & 0xFF), d1 = (int)((v >> 8) & 0x7F), d2 = (int)((v >> 16) & 0x7F);
                    if (status < 0x80 || status >= 0xF8) return;   // running status leftovers and clock / active sensing
                    Outbox.TryAdd(Obj("type", "midi", "device", dev, "bytes", new[] { status, d1, d2 }));
                };
                IntPtr hIn;
                if (midiInOpen(out hIn, (uint)idx, x.Proc, IntPtr.Zero, CALLBACK_FUNCTION) != 0) { missing.Add(w); continue; }
                x.Handle = hIn;
                midiInStart(hIn);
                Inputs[w] = x;
                opened.Add(x.Name);
            }
            return Obj("opened", opened, "missing", missing);
        }
    }

    static IntPtr OutputFor(string name) {
        IntPtr h;
        if (Outputs.TryGetValue(name, out h)) return h;
        var names = OutNames();
        int idx = names.FindIndex(n => n != null && string.Equals(n, name, StringComparison.OrdinalIgnoreCase));
        if (idx < 0) return IntPtr.Zero;
        if (midiOutOpen(out h, (uint)idx, IntPtr.Zero, IntPtr.Zero, 0) != 0) return IntPtr.Zero;
        Outputs[name] = h;
        return h;
    }

    static string MidiSend(string device, List<int> bytes) {
        if (bytes.Count == 0 || bytes.Count > 1024 || bytes.Any(b => b < 0 || b > 255)) return "bad_params";
        lock (MidiLock) {
            IntPtr h = OutputFor(device);
            if (h == IntPtr.Zero) return "not_found";
            if (bytes[0] != 0xF0) {
                if (bytes.Count > 3 || bytes[0] < 0x80) return "bad_params";
                uint msg = (uint)bytes[0] | ((uint)(bytes.Count > 1 ? bytes[1] : 0) << 8) | ((uint)(bytes.Count > 2 ? bytes[2] : 0) << 16);
                return midiOutShortMsg(h, msg) == 0 ? null : "failed";
            }
            if (bytes[bytes.Count - 1] != 0xF7) return "bad_params";
            IntPtr data = Marshal.AllocHGlobal(bytes.Count);
            var hdr = new MIDIHDR { lpData = data, dwBufferLength = (uint)bytes.Count, dwBytesRecorded = (uint)bytes.Count, dwReserved = new IntPtr[8] };
            int size = Marshal.SizeOf(typeof(MIDIHDR));
            IntPtr ph = Marshal.AllocHGlobal(size);
            try {
                Marshal.Copy(bytes.Select(b => (byte)b).ToArray(), 0, data, bytes.Count);
                Marshal.StructureToPtr(hdr, ph, false);
                if (midiOutPrepareHeader(h, ph, (uint)size) != 0) return "failed";
                int rc = midiOutLongMsg(h, ph, (uint)size);
                for (int i = 0; i < 200 && rc == 0; i++) {
                    var cur = (MIDIHDR)Marshal.PtrToStructure(ph, typeof(MIDIHDR));
                    if ((cur.dwFlags & MHDR_DONE) != 0) break;
                    Thread.Sleep(5);
                }
                midiOutUnprepareHeader(h, ph, (uint)size);
                return rc == 0 ? null : "failed";
            } finally { Marshal.FreeHGlobal(ph); Marshal.FreeHGlobal(data); }
        }
    }

    // ── game controllers ────────────────────────────────────────────────────────────────────
    [StructLayout(LayoutKind.Sequential)] struct XINPUT_GAMEPAD { public ushort wButtons; public byte bLeftTrigger, bRightTrigger; public short sThumbLX, sThumbLY, sThumbRX, sThumbRY; }
    [StructLayout(LayoutKind.Sequential)] struct XINPUT_STATE { public uint dwPacketNumber; public XINPUT_GAMEPAD Gamepad; }
    [DllImport("xinput1_4.dll")] static extern uint XInputGetState(uint idx, out XINPUT_STATE state);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct JOYCAPS { public ushort wMid, wPid; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szPname;
        public uint wXmin, wXmax, wYmin, wYmax, wZmin, wZmax, wNumButtons, wPeriodMin, wPeriodMax, wRmin, wRmax, wUmin, wUmax, wVmin, wVmax, wCaps, wMaxAxes, wNumAxes, wMaxButtons;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szRegKey; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szOEMVxD; }
    [StructLayout(LayoutKind.Sequential)]
    struct JOYINFOEX { public uint dwSize, dwFlags, dwXpos, dwYpos, dwZpos, dwRpos, dwUpos, dwVpos, dwButtons, dwButtonNumber, dwPOV, dwReserved1, dwReserved2; }
    [DllImport("winmm.dll")] static extern uint joyGetNumDevs();
    [DllImport("winmm.dll", CharSet = CharSet.Unicode)] static extern int joyGetDevCapsW(UIntPtr id, out JOYCAPS caps, uint size);
    [DllImport("winmm.dll")] static extern int joyGetPosEx(uint id, ref JOYINFOEX info);
    const uint JOY_RETURNALL = 0xFF;

    static readonly string[] XButtons = { "Up", "Down", "Left", "Right", "Start", "Back", "LS", "RS", "LB", "RB", null, null, "A", "B", "X", "Y" };
    static readonly Dictionary<string, HashSet<string>> Held = new Dictionary<string, HashSet<string>>();
    static readonly Dictionary<string, string> PadNames = new Dictionary<string, string>();
    static volatile bool Watching;
    static Thread Poller;
    static bool XInputMissing;
    static readonly object PadLock = new object();

    static HashSet<string> XState(XINPUT_GAMEPAD g) {
        var s = new HashSet<string>();
        for (int b = 0; b < 16; b++) if (XButtons[b] != null && (g.wButtons & (1 << b)) != 0) s.Add(XButtons[b]);
        if (g.bLeftTrigger > 128) s.Add("LT");
        if (g.bRightTrigger > 128) s.Add("RT");
        const int T = 19660;   // 60% of full deflection
        if (g.sThumbLY > T) s.Add("LS_Up"); if (g.sThumbLY < -T) s.Add("LS_Down"); if (g.sThumbLX < -T) s.Add("LS_Left"); if (g.sThumbLX > T) s.Add("LS_Right");
        if (g.sThumbRY > T) s.Add("RS_Up"); if (g.sThumbRY < -T) s.Add("RS_Down"); if (g.sThumbRX < -T) s.Add("RS_Left"); if (g.sThumbRX > T) s.Add("RS_Right");
        return s;
    }
    static void Axis(HashSet<string> s, string n, uint v, uint lo, uint hi) {
        if (hi <= lo) return;
        double x = (v - (double)lo) / (hi - lo) * 2 - 1;
        if (x > 0.6) s.Add(n + "+"); else if (x < -0.6) s.Add(n + "-");
    }
    static HashSet<string> JState(JOYINFOEX j, JOYCAPS c) {
        var s = new HashSet<string>();
        for (int b = 0; b < 32; b++) if ((j.dwButtons & (1u << b)) != 0) s.Add("B" + (b + 1));
        if (j.dwPOV != 0xFFFF && j.dwPOV <= 36000) {
            uint p = j.dwPOV;
            if (p >= 31500 || p <= 4500) s.Add("POV_Up");
            if (p >= 4500 && p <= 13500) s.Add("POV_Right");
            if (p >= 13500 && p <= 22500) s.Add("POV_Down");
            if (p >= 22500 && p <= 31500) s.Add("POV_Left");
        }
        Axis(s, "X", j.dwXpos, c.wXmin, c.wXmax); Axis(s, "Y", j.dwYpos, c.wYmin, c.wYmax);
        if (c.wNumAxes > 2) { Axis(s, "Z", j.dwZpos, c.wZmin, c.wZmax); Axis(s, "R", j.dwRpos, c.wRmin, c.wRmax); }
        if (c.wNumAxes > 4) { Axis(s, "U", j.dwUpos, c.wUmin, c.wUmax); Axis(s, "V", j.dwVpos, c.wVmin, c.wVmax); }
        return s;
    }

    static void Diff(string pad, HashSet<string> now) {
        HashSet<string> before;
        if (!Held.TryGetValue(pad, out before)) { Held[pad] = now; return; }   // the first look only records what is held
        string name; PadNames.TryGetValue(pad, out name);
        foreach (var c in now) if (!before.Contains(c)) Outbox.TryAdd(Obj("type", "pad", "pad", pad, "name", name, "control", c, "down", true));
        foreach (var c in before) if (!now.Contains(c)) Outbox.TryAdd(Obj("type", "pad", "pad", pad, "name", name, "control", c, "down", false));
        Held[pad] = now;
    }

    class Joy { public uint Id; public JOYCAPS Caps; }
    static List<Joy> Joysticks = new List<Joy>();
    static bool[] XConnected = new bool[4];

    static List<object> ListPads(bool refresh) {
        var pads = new List<object>();
        if (!XInputMissing) {
            for (uint i = 0; i < 4; i++) {
                XINPUT_STATE st;
                try { XConnected[i] = XInputGetState(i, out st) == 0; } catch { XInputMissing = true; break; }
                if (XConnected[i]) { var id = "xinput:" + i; PadNames[id] = "Xbox controller " + (i + 1); pads.Add(Obj("id", id, "name", PadNames[id])); }
            }
        }
        bool anyX = XConnected.Any(x => x);
        var joys = new List<Joy>();
        uint n = Math.Min(joyGetNumDevs(), 16u);
        for (uint i = 0; i < n; i++) {
            JOYCAPS c;
            if (joyGetDevCapsW(new UIntPtr(i), out c, (uint)Marshal.SizeOf(typeof(JOYCAPS))) != 0) continue;
            var info = new JOYINFOEX { dwSize = (uint)Marshal.SizeOf(typeof(JOYINFOEX)), dwFlags = JOY_RETURNALL };
            if (joyGetPosEx(i, ref info) != 0) continue;   // not plugged in
            // An Xbox controller also shows up here; it is read through XInput instead, so it does not fire twice.
            if (anyX && System.Text.RegularExpressions.Regex.IsMatch(c.szPname ?? "", "xbox|xinput", System.Text.RegularExpressions.RegexOptions.IgnoreCase)) continue;
            joys.Add(new Joy { Id = i, Caps = c });
            var id = "joy:" + i; PadNames[id] = string.IsNullOrWhiteSpace(c.szPname) ? "Controller " + (i + 1) : c.szPname.Trim();
            pads.Add(Obj("id", id, "name", PadNames[id]));
        }
        if (refresh) Joysticks = joys;
        return pads;
    }

    static void Poll() {
        var lastScan = DateTime.MinValue;
        while (Watching) {
            lock (PadLock) {
            if ((DateTime.UtcNow - lastScan).TotalSeconds >= 2) { try { ListPads(true); } catch { } lastScan = DateTime.UtcNow; }
            for (uint i = 0; i < 4 && !XInputMissing; i++) {
                if (!XConnected[i]) { Held.Remove("xinput:" + i); continue; }
                XINPUT_STATE st;
                if (XInputGetState(i, out st) != 0) { XConnected[i] = false; continue; }
                Diff("xinput:" + i, XState(st.Gamepad));
            }
            foreach (var j in Joysticks) {
                var info = new JOYINFOEX { dwSize = (uint)Marshal.SizeOf(typeof(JOYINFOEX)), dwFlags = JOY_RETURNALL };
                if (joyGetPosEx(j.Id, ref info) != 0) { Held.Remove("joy:" + j.Id); continue; }
                Diff("joy:" + j.Id, JState(info, j.Caps));
            }
            }
            Thread.Sleep(16);
        }
        Held.Clear();
    }

    // ── plumbing ────────────────────────────────────────────────────────────────────────────
    static void Send(Dictionary<string, object> o) {
        var s = Json.Serialize(o);
        lock (OutLock) { Console.Out.WriteLine(s); Console.Out.Flush(); }
    }
    static Dictionary<string, object> Obj(params object[] kv) {
        var d = new Dictionary<string, object>();
        for (int i = 0; i + 1 < kv.Length; i += 2) d[(string)kv[i]] = kv[i + 1];
        return d;
    }
    static Dictionary<string, object> Reply(object id, Dictionary<string, object> extra) {
        var d = Obj("id", id, "ok", true);
        if (extra != null) foreach (var kv in extra) d[kv.Key] = kv.Value;
        return d;
    }
    static Dictionary<string, object> Fail(object id, string code, string message) { return Obj("id", id, "ok", false, "error", code, "message", message); }
    static List<string> Strings(object v) {
        var o = new List<string>();
        var arr = v as System.Collections.IEnumerable;
        if (arr == null || v is string) return o;
        foreach (var x in arr) if (x != null) { var s = x.ToString(); if (s.Length > 0 && s.Length <= 64) o.Add(s); }
        return o.Take(32).ToList();
    }
    static List<int> Ints(object v) {
        var o = new List<int>();
        var arr = v as System.Collections.IEnumerable;
        if (arr == null || v is string) return o;
        foreach (var x in arr) { int n; if (x != null && int.TryParse(x.ToString(), out n)) o.Add(n); else o.Add(-1); }
        return o;
    }

    static void Handle(Dictionary<string, object> m) {
        object id = m.ContainsKey("id") ? m["id"] : null;
        string op = m.ContainsKey("op") ? m["op"] as string : null;
        try {
            switch (op) {
                case "midi.list":
                    Send(Reply(id, Obj("inputs", Named(InNames()), "outputs", Named(OutNames())))); break;
                case "midi.open":
                    Send(Reply(id, MidiOpen(Strings(m.ContainsKey("names") ? m["names"] : null)))); break;
                case "midi.send": {
                    string dev = m.ContainsKey("device") ? m["device"] as string : null;
                    if (string.IsNullOrEmpty(dev) || dev.Length > 64) { Send(Fail(id, "bad_params", "device")); break; }
                    string err = MidiSend(dev, Ints(m.ContainsKey("bytes") ? m["bytes"] : null));
                    Send(err == null ? Reply(id, null) : Fail(id, err, err == "not_found" ? "That MIDI output is not connected" : "MIDI send failed"));
                    break;
                }
                case "pad.list":
                    List<object> pads; lock (PadLock) pads = ListPads(false);
                    Send(Reply(id, Obj("pads", pads))); break;
                case "pad.watch": {
                    bool on = m.ContainsKey("on") && m["on"] is bool && (bool)m["on"];
                    if (on && !Watching) { Watching = true; Poller = new Thread(Poll) { IsBackground = true }; Poller.Start(); }
                    if (!on) Watching = false;
                    Send(Reply(id, null));
                    break;
                }
                default: Send(Fail(id, "bad_params", "unknown op")); break;
            }
        } catch (Exception e) { Send(Fail(id, "failed", e.Message)); }
    }

    public static void Main() {
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        var writer = new Thread(() => { foreach (var o in Outbox.GetConsumingEnumerable()) Send(o); }) { IsBackground = true };
        writer.Start();
        Send(Obj("type", "ready"));
        string line;
        while ((line = Console.In.ReadLine()) != null) {
            line = line.Trim();
            if (line.Length == 0 || line.Length > 8000) continue;
            Dictionary<string, object> m;
            try { m = Json.Deserialize<Dictionary<string, object>>(line); } catch { continue; }
            if (m == null) continue;
            var copy = m;
            Task.Run(() => Handle(copy));
        }
        Watching = false;
        lock (MidiLock) {
            foreach (var x in Inputs.Values) CloseInput(x);
            foreach (var h in Outputs.Values) { try { midiOutClose(h); } catch { } }
        }
    }
}
