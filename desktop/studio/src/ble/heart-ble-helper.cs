/*
 * CertiFried Studio: Bluetooth LE heart-rate helper (Studio 0.2.14, discovery reworked in 0.2.17, link held in 0.2.19).
 *
 * The same approach as govee-ble-helper.cs: Windows' own WinRT Bluetooth API with the normal driver, built with the .NET
 * Framework C# compiler by scripts/build-ble-helper.ps1, started by src/main/heart-rate.js. It reads any device that
 * follows the Bluetooth SIG Heart Rate Service: a chest strap, a Garmin with "Broadcast heart rate", or a Wear OS watch
 * running an app such as Heart for Bluetooth. It never writes to the device apart from switching notifications on, and it
 * makes no network connections. scan, probe and paired only read: they never pair, unpair or change Windows settings.
 *
 * Protocol: one JSON object per line on stdin, one per line on stdout.
 *   { id, op: 'scan', ms }           → { id, ok, devices: [advertiser] }   every advertiser heard, named or not (0.2.17)
 *     advertiser: { address, addressType: 'public'|'random'|null, name, rssi, rssiMax, seen, connectable, scanResponse,
 *                   uuids: ['180D', '<128-bit>'...], hrIn: null|'adv'|'scan_response'|'service_data',
 *                   manufacturers: [{ id, hex }], serviceData: [{ uuid, hex }], txPower, hr }
 *     hr: 0x180D is in the advertisement, the scan response or the service data. heart-rate.js sorts and marks candidates.
 *   { id, op: 'probe', address, addressType?, ms? }
 *                                    → { id, ok, address, name, reachable, status, paired, services: ['1800', '180D'...],
 *                                        hr, measurement, battery, ms }   GATT services read uncached; nothing is subscribed
 *   { id, op: 'paired', check? }     → { id, ok, le: [{ address, name, connected, hr, status }], classic: [{ address, name, connected }] }
 *                                      Windows' paired list. check: also ask each paired LE device for 0x180D (uncached).
 *   { id, op: 'connect', address, addressType? } → { id, ok, name, battery, batteryService, via, cache, session }
 *                                    subscribes to 0x2A37 notifications. 0.2.19: opens the bonded device by its Windows id
 *                                    when it is in the paired list (via 'bond'; no advert needed), else by address
 *                                    (via 'address'); holds a GattSession with MaintainConnection; reads the services
 *                                    from Windows' cache first and asks the device again (cache 'uncached') only when
 *                                    that fails. batteryService: the device has the SIG Battery Service 0x180F.
 *   { id, op: 'resubscribe' }        → { id, ok, cache, session }   0.2.19: switch 0x2A37 notifications on again on the
 *                                    held link (the watchdog's first step when readings stop); finds the characteristic
 *                                    again, uncached, if the old one no longer answers.
 *   { id, op: 'disconnect' }         → { id, ok }
 *   events: { type: 'ready' } | { type: 'hr', address, hex } (each 0x2A37 notification, raw bytes)
 *           | { type: 'battery', address, percent } | { type: 'log', message }
 *           | { type: 'link', address, connected, at, why, session }   0.2.19: why is what reported it ('connect' or
 *             'connection_status'), session the GattSession status, at the UTC time
 *           | { type: 'services_changed', address, at }   0.2.19: the device said its GATT services changed (the watch app
 *             restarted its server): heart-rate.js re-subscribes
 * Errors: { id, ok: false, error: code, message }. Codes: not_found, no_service, access_denied, timeout, bad_params,
 * no_adapter, unreachable, failed.
 *
 * GATT (Bluetooth SIG assigned numbers): Heart Rate service 0x180D, Heart Rate Measurement 0x2A37 (notify),
 * Battery service 0x180F, Battery Level 0x2A19 (read, sometimes notify). One connected device at a time; probes run
 * one at a time too.
 */
using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.Advertisement;
using Windows.Devices.Bluetooth.GenericAttributeProfile;
using Windows.Devices.Enumeration;
using Windows.Foundation;

public static class HeartBleHelper {
    static readonly Guid HrService = BluetoothUuidHelper.FromShortId(0x180D);
    static readonly Guid HrMeasurement = BluetoothUuidHelper.FromShortId(0x2A37);
    static readonly Guid BatteryService = BluetoothUuidHelper.FromShortId(0x180F);
    static readonly Guid BatteryLevel = BluetoothUuidHelper.FromShortId(0x2A19);
    static readonly object OutLock = new object();
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly SemaphoreSlim Gate = new SemaphoreSlim(1, 1);
    static readonly SemaphoreSlim ProbeGate = new SemaphoreSlim(1, 1);
    const int MaxAdvertisers = 200;

    // 0.2.19: everything the link needs stays referenced here until Drop(): a disposed or collected device, service or
    // session lets Windows close the link.
    static BluetoothLEDevice Device;
    static GattSession Session;
    static GattDeviceService HrSvc;
    static GattDeviceService BatterySvc;
    static GattCharacteristic Measurement;
    static GattCharacteristic Battery;
    static ulong Address;
    static string Now() { return DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"); }

    static void Send(Dictionary<string, object> o) {
        var s = Json.Serialize(o);
        lock (OutLock) { Console.Out.WriteLine(s); Console.Out.Flush(); }
    }
    static Dictionary<string, object> Obj(params object[] kv) {
        var d = new Dictionary<string, object>();
        for (int i = 0; i + 1 < kv.Length; i += 2) d[(string)kv[i]] = kv[i + 1];
        return d;
    }
    static void Log(string m) { Send(Obj("type", "log", "message", m)); }
    static string AddrText(ulong a) { return a.ToString("X12"); }
    static ulong ParseAddr(object v) {
        var s = (v as string ?? "").Replace(":", "").Replace("-", "").Trim();
        if (s.Length != 12) throw new ArgumentException("bad_params");
        ulong a;
        if (!ulong.TryParse(s, System.Globalization.NumberStyles.HexNumber, null, out a)) throw new ArgumentException("bad_params");
        return a;
    }
    static string Hex(byte[] b) { return BitConverter.ToString(b).Replace("-", "").ToLowerInvariant(); }
    static string HexCap(byte[] b, int max) { return Hex(b.Length > max ? b.Take(max).ToArray() : b); }

    /** "180D" for a Bluetooth SIG 16-bit UUID (0000xxxx-0000-1000-8000-00805f9b34fb), otherwise the full lower-case UUID. */
    static string UuidText(Guid g) {
        var s = g.ToString().ToLowerInvariant();
        if (s.StartsWith("0000") && s.EndsWith("-0000-1000-8000-00805f9b34fb")) return s.Substring(4, 4).ToUpperInvariant();
        return s;
    }

    static string AddrTypeText(BluetoothAddressType t) {
        return t == BluetoothAddressType.Public ? "public" : t == BluetoothAddressType.Random ? "random" : null;
    }

    // Windows 10 2004+ (19041) members, read in their own methods so an older Windows only loses these fields.
    static string AddressTypeOf(BluetoothLEAdvertisementReceivedEventArgs a) {
        try { return AddressTypeOf2(a); } catch { return null; }
    }
    static string AddressTypeOf2(BluetoothLEAdvertisementReceivedEventArgs a) { return AddrTypeText(a.BluetoothAddressType); }
    static object TxPowerOf(BluetoothLEAdvertisementReceivedEventArgs a) {
        try { return TxPowerOf2(a); } catch { return null; }
    }
    static object TxPowerOf2(BluetoothLEAdvertisementReceivedEventArgs a) { var t = a.TransmitPowerLevelInDBm; return t == null ? null : (object)(int)t.Value; }

    class Seen {
        public ulong Address;
        public string AddressType;
        public string Name = "";
        public int Rssi;
        public int RssiMax = -200;
        public int Count;
        public bool Connectable;
        public bool ScanResponse;
        public string HrIn;
        public object TxPower;
        public readonly List<string> Uuids = new List<string>();
        public readonly Dictionary<int, string> Manufacturers = new Dictionary<int, string>();
        public readonly Dictionary<string, string> ServiceData = new Dictionary<string, string>();
    }

    static void AddUuid(Seen d, string u) { if (!d.Uuids.Contains(u) && d.Uuids.Count < 24) d.Uuids.Add(u); }

    static void Absorb(Seen d, BluetoothLEAdvertisementReceivedEventArgs a) {
        var adv = a.Advertisement;
        var type = a.AdvertisementType;
        var isResponse = type == BluetoothLEAdvertisementType.ScanResponse;
        d.Count++;
        d.Rssi = a.RawSignalStrengthInDBm;
        if (d.Rssi > d.RssiMax) d.RssiMax = d.Rssi;
        if (isResponse) d.ScanResponse = true;
        if (type == BluetoothLEAdvertisementType.ConnectableUndirected || type == BluetoothLEAdvertisementType.ConnectableDirected) d.Connectable = true;
        if (d.AddressType == null) d.AddressType = AddressTypeOf(a);
        if (d.TxPower == null) d.TxPower = TxPowerOf(a);
        var name = adv.LocalName ?? "";
        if (name.Length > 0) d.Name = name.Length > 80 ? name.Substring(0, 80) : name;
        foreach (var g in adv.ServiceUuids) {
            AddUuid(d, UuidText(g));
            if (g == HrService && d.HrIn != "adv") d.HrIn = isResponse ? "scan_response" : "adv";
        }
        foreach (var m in adv.ManufacturerData) {
            if (d.Manufacturers.Count >= 8 && !d.Manufacturers.ContainsKey(m.CompanyId)) continue;
            d.Manufacturers[m.CompanyId] = HexCap(m.Data.ToArray(), 32);
        }
        // Service data: AD types 0x16 (16-bit UUID), 0x20 (32-bit), 0x21 (128-bit), each followed by the data.
        foreach (var s in adv.DataSections) {
            var b = s.Data.ToArray();
            string u = null; int skip = 0;
            if (s.DataType == 0x16 && b.Length >= 2) { u = ((b[1] << 8) | b[0]).ToString("X4"); skip = 2; }
            else if (s.DataType == 0x20 && b.Length >= 4) { u = BitConverter.ToUInt32(b, 0).ToString("X8"); skip = 4; }
            else if (s.DataType == 0x21 && b.Length >= 16) { u = UuidText(new Guid(b.Take(16).ToArray())); skip = 16; }
            if (u == null) continue;
            if (d.ServiceData.Count < 8 || d.ServiceData.ContainsKey(u)) d.ServiceData[u] = HexCap(b.Skip(skip).ToArray(), 32);
            if (u == "180D" && d.HrIn == null) d.HrIn = "service_data";
        }
    }

    static Dictionary<string, object> SeenView(Seen d) {
        return Obj(
            "address", AddrText(d.Address), "addressType", d.AddressType, "name", d.Name, "rssi", d.Rssi, "rssiMax", d.RssiMax,
            "seen", d.Count, "connectable", d.Connectable, "scanResponse", d.ScanResponse, "uuids", d.Uuids.ToArray(),
            "hrIn", d.HrIn, "hr", d.HrIn != null, "txPower", d.TxPower,
            "manufacturers", d.Manufacturers.Select(kv => Obj("id", kv.Key, "hex", kv.Value)).ToArray(),
            "serviceData", d.ServiceData.Select(kv => Obj("uuid", kv.Key, "hex", kv.Value)).ToArray());
    }

    static async Task<List<Dictionary<string, object>>> Scan(int ms) {
        var seen = new Dictionary<ulong, Seen>();
        var w = new BluetoothLEAdvertisementWatcher();
        w.ScanningMode = BluetoothLEScanningMode.Active;   // ask for scan responses: names and extra UUIDs are often only there
        w.Received += (s, a) => {
            lock (seen) {
                Seen d;
                if (!seen.TryGetValue(a.BluetoothAddress, out d)) {
                    if (seen.Count >= MaxAdvertisers) return;
                    d = new Seen { Address = a.BluetoothAddress };
                    seen[a.BluetoothAddress] = d;
                }
                try { Absorb(d, a); } catch (Exception ex) { Log("scan: " + ex.Message); }
            }
        };
        w.Start();
        await Task.Delay(Math.Max(1000, Math.Min(ms, 30000)));
        w.Stop();
        if (w.Status == BluetoothLEAdvertisementWatcherStatus.Aborted) throw new InvalidOperationException("no_adapter");
        lock (seen) { return seen.Values.Select(SeenView).ToList(); }
    }

    static async Task<T> WithTimeout<T>(IAsyncOperation<T> op, CancellationToken ct) {
        try { return await op.AsTask(ct); }
        catch (OperationCanceledException) { throw new TimeoutException(); }   // TaskCanceledException included
    }

    static async Task<BluetoothLEDevice> Open(ulong address, string addressType, CancellationToken ct) {
        if (addressType == "random") return await WithTimeout(BluetoothLEDevice.FromBluetoothAddressAsync(address, BluetoothAddressType.Random), ct);
        if (addressType == "public") return await WithTimeout(BluetoothLEDevice.FromBluetoothAddressAsync(address, BluetoothAddressType.Public), ct);
        return await WithTimeout(BluetoothLEDevice.FromBluetoothAddressAsync(address), ct);
    }

    static string StatusText(GattCommunicationStatus s) {
        switch (s) {
            case GattCommunicationStatus.Success: return "success";
            case GattCommunicationStatus.Unreachable: return "unreachable";
            case GattCommunicationStatus.ProtocolError: return "protocol_error";
            case GattCommunicationStatus.AccessDenied: return "access_denied";
            default: return s.ToString().ToLowerInvariant();
        }
    }

    /** Connect, list every GATT service without the cache, look for 0x180D / 0x2A37, then let go. Never pairs. */
    static async Task<Dictionary<string, object>> Probe(ulong address, string addressType, int ms) {
        await ProbeGate.WaitAsync();
        var started = DateTime.UtcNow;
        BluetoothLEDevice dev = null;
        var services = new List<GattDeviceService>();
        try {
            using (var cts = new CancellationTokenSource(Math.Max(2000, Math.Min(ms, 20000)))) {
                dev = await Open(address, addressType, cts.Token);
                if (dev == null) throw new InvalidOperationException("not_found");
                var r = Obj("address", AddrText(address), "name", dev.Name ?? "", "paired", false, "reachable", false, "status", "unknown",
                    "services", new string[0], "hr", false, "measurement", false, "battery", false);
                try { r["paired"] = dev.DeviceInformation.Pairing.IsPaired; } catch { }
                var sr = await WithTimeout(dev.GetGattServicesAsync(BluetoothCacheMode.Uncached), cts.Token);
                r["status"] = StatusText(sr.Status);
                if (sr.Status == GattCommunicationStatus.Success) {
                    r["reachable"] = true;
                    services.AddRange(sr.Services);
                    var ids = services.Select(s => UuidText(s.Uuid)).Distinct().ToArray();
                    r["services"] = ids;
                    r["battery"] = services.Any(s => s.Uuid == BatteryService);
                    var hs = services.FirstOrDefault(s => s.Uuid == HrService);
                    if (hs != null) {
                        r["hr"] = true;
                        var cr = await WithTimeout(hs.GetCharacteristicsForUuidAsync(HrMeasurement, BluetoothCacheMode.Uncached), cts.Token);
                        r["measurement"] = cr.Status == GattCommunicationStatus.Success && cr.Characteristics.Count > 0 &&
                            (cr.Characteristics[0].CharacteristicProperties & GattCharacteristicProperties.Notify) != 0;
                    }
                }
                var nm = dev.Name ?? "";
                if (nm.Length > 0) r["name"] = nm.Length > 80 ? nm.Substring(0, 80) : nm;
                r["ms"] = (int)(DateTime.UtcNow - started).TotalMilliseconds;
                return r;
            }
        } finally {
            foreach (var s in services) { try { s.Dispose(); } catch { } }
            try { if (dev != null) dev.Dispose(); } catch { }
            ProbeGate.Release();
        }
    }

    /** Windows' paired Bluetooth devices (LE and classic). With check, each paired LE device is asked for 0x180D. */
    static async Task<Dictionary<string, object>> Paired(bool check) {
        var le = new List<Dictionary<string, object>>();
        var classic = new List<Dictionary<string, object>>();
        var leList = await DeviceInformation.FindAllAsync(BluetoothLEDevice.GetDeviceSelectorFromPairingState(true));
        foreach (var di in leList.Take(30)) {
            BluetoothLEDevice dev = null;
            try {
                dev = await BluetoothLEDevice.FromIdAsync(di.Id);
                if (dev == null) continue;
                var d = Obj("address", AddrText(dev.BluetoothAddress), "addressType", AddrTypeText(dev.BluetoothAddressType), "name", dev.Name ?? di.Name ?? "",
                    "connected", dev.ConnectionStatus == BluetoothConnectionStatus.Connected, "hr", false, "status", "not_checked");
                // What Windows already knows costs nothing; only `check` asks the device itself.
                var cached = await dev.GetGattServicesForUuidAsync(HrService, BluetoothCacheMode.Cached);
                if (cached.Status == GattCommunicationStatus.Success && cached.Services.Count > 0) { d["hr"] = true; d["status"] = "cached"; }
                foreach (var s in cached.Services) { try { s.Dispose(); } catch { } }
                if (check && !(bool)d["hr"]) {
                    try {
                        using (var cts = new CancellationTokenSource(6000)) {
                            var sr = await WithTimeout(dev.GetGattServicesForUuidAsync(HrService, BluetoothCacheMode.Uncached), cts.Token);
                            d["status"] = StatusText(sr.Status);
                            if (sr.Status == GattCommunicationStatus.Success && sr.Services.Count > 0) d["hr"] = true;
                            foreach (var s in sr.Services) { try { s.Dispose(); } catch { } }
                        }
                    } catch (TimeoutException) { d["status"] = "timeout"; }
                }
                le.Add(d);
            } catch (Exception ex) { Log("paired: " + ex.Message); }
            finally { try { if (dev != null) dev.Dispose(); } catch { } }
        }
        var clList = await DeviceInformation.FindAllAsync(BluetoothDevice.GetDeviceSelectorFromPairingState(true));
        foreach (var di in clList.Take(30)) {
            BluetoothDevice dev = null;
            try {
                dev = await BluetoothDevice.FromIdAsync(di.Id);
                if (dev == null) continue;
                classic.Add(Obj("address", AddrText(dev.BluetoothAddress), "name", dev.Name ?? di.Name ?? "",
                    "connected", dev.ConnectionStatus == BluetoothConnectionStatus.Connected));
            } catch (Exception ex) { Log("paired classic: " + ex.Message); }
            finally { try { if (dev != null) dev.Dispose(); } catch { } }
        }
        return Obj("le", le.ToArray(), "classic", classic.ToArray());
    }

    static void Drop() {
        try { if (Measurement != null) Measurement.ValueChanged -= OnMeasurement; } catch { }
        try { if (Battery != null) Battery.ValueChanged -= OnBattery; } catch { }
        try { if (Session != null) { Session.SessionStatusChanged -= OnSession; Session.MaintainConnection = false; Session.Dispose(); } } catch { }
        try { if (HrSvc != null) HrSvc.Dispose(); } catch { }
        try { if (BatterySvc != null) BatterySvc.Dispose(); } catch { }
        try { if (Device != null) { Device.ConnectionStatusChanged -= OnLink; Device.GattServicesChanged -= OnServicesChanged; Device.Dispose(); } } catch { }
        Device = null; Session = null; HrSvc = null; BatterySvc = null; Measurement = null; Battery = null;
    }

    static void OnMeasurement(GattCharacteristic c, GattValueChangedEventArgs e) {
        Send(Obj("type", "hr", "address", AddrText(Address), "hex", Hex(e.CharacteristicValue.ToArray())));
    }
    static void OnBattery(GattCharacteristic c, GattValueChangedEventArgs e) {
        var b = e.CharacteristicValue.ToArray();
        if (b.Length > 0) Send(Obj("type", "battery", "address", AddrText(Address), "percent", (int)b[0]));
    }
    static string SessionText() {
        try { return Session == null ? null : Session.SessionStatus.ToString().ToLowerInvariant(); } catch { return null; }
    }
    static void OnLink(BluetoothLEDevice d, object o) {
        bool up = false;
        try { up = d.ConnectionStatus == BluetoothConnectionStatus.Connected; } catch { }
        Send(Obj("type", "link", "address", AddrText(Address), "connected", up, "at", Now(), "why", "connection_status", "session", SessionText()));
    }
    static void OnSession(GattSession s, GattSessionStatusChangedEventArgs e) {
        string err = null;
        try { err = e.Error.ToString().ToLowerInvariant(); } catch { }
        // Only the session is reported here; the link itself is reported by OnLink.
        Log("session " + e.Status.ToString().ToLowerInvariant() + (err != null && err != "success" ? " (" + err + ")" : "") + " at " + Now());
    }
    static void OnServicesChanged(BluetoothLEDevice d, object o) {
        Send(Obj("type", "services_changed", "address", AddrText(Address), "at", Now()));
    }

    /** The bonded device's Windows id from the paired LE list, or null. Its id ends with the device address (aa:bb:..). */
    static async Task<string> BondedId(ulong address) {
        try {
            var hex = AddrText(address);
            var want = string.Join(":", Enumerable.Range(0, 6).Select(i => hex.Substring(i * 2, 2))).ToLowerInvariant();
            var list = await DeviceInformation.FindAllAsync(BluetoothLEDevice.GetDeviceSelectorFromPairingState(true));
            foreach (var di in list) if ((di.Id ?? "").ToLowerInvariant().EndsWith(want)) return di.Id;
        } catch (Exception ex) { Log("paired lookup: " + ex.Message); }
        return null;
    }

    /** Hold the link open (Windows 10 1803+). Kept in its own method so an older Windows only loses this. */
    static async Task<string> Hold(BluetoothLEDevice dev) {
        try { return await Hold2(dev); } catch (Exception ex) { Log("session: " + ex.Message); return null; }
    }
    static async Task<string> Hold2(BluetoothLEDevice dev) {
        var s = await GattSession.FromDeviceIdAsync(dev.BluetoothDeviceId);
        if (s == null) return null;
        s.MaintainConnection = true;
        s.SessionStatusChanged += OnSession;
        Session = s;
        return SessionText();
    }

    /** Find 0x2A37 on the held service and switch notifications on. Cached first; uncached when asked or when that fails. */
    static async Task<string> Subscribe(bool uncached) {
        for (int pass = uncached ? 1 : 0; pass < 2; pass++) {
            var mode = pass == 0 ? BluetoothCacheMode.Cached : BluetoothCacheMode.Uncached;
            if (pass == 1) {
                var sr = await Device.GetGattServicesForUuidAsync(HrService, BluetoothCacheMode.Uncached);
                if (sr.Status != GattCommunicationStatus.Success || sr.Services.Count == 0) {
                    Log("subscribe: heart-rate service " + StatusText(sr.Status) + ", " + sr.Services.Count + " found");
                    return sr.Status == GattCommunicationStatus.Unreachable ? "unreachable" : sr.Status == GattCommunicationStatus.AccessDenied ? "access_denied" : "no_service";
                }
                try { if (HrSvc != null) HrSvc.Dispose(); } catch { }
                HrSvc = sr.Services[0];
                for (int i = 1; i < sr.Services.Count; i++) { try { sr.Services[i].Dispose(); } catch { } }
            }
            if (HrSvc == null) continue;
            var cr = await HrSvc.GetCharacteristicsForUuidAsync(HrMeasurement, mode);
            if (cr.Status != GattCommunicationStatus.Success || cr.Characteristics.Count == 0) {
                Log("subscribe: measurement " + StatusText(cr.Status) + " (" + (pass == 0 ? "cached" : "uncached") + ")");
                continue;
            }
            try { if (Measurement != null) Measurement.ValueChanged -= OnMeasurement; } catch { }
            Measurement = cr.Characteristics[0];
            Measurement.ValueChanged += OnMeasurement;
            var st = await Measurement.WriteClientCharacteristicConfigurationDescriptorAsync(GattClientCharacteristicConfigurationDescriptorValue.Notify);
            if (st == GattCommunicationStatus.Success) return pass == 0 ? "cached" : "uncached";
            Log("subscribe: notifications " + StatusText(st) + " (" + (pass == 0 ? "cached" : "uncached") + ")");
            if (st == GattCommunicationStatus.AccessDenied && pass == 1) return "access_denied";
        }
        return "no_service";
    }

    static async Task<GattDeviceServicesResult> HrServices(BluetoothLEDevice dev) {
        // 0.2.19: Windows' cache first (no radio traffic), then the device itself when the cache has nothing.
        var sr = await dev.GetGattServicesForUuidAsync(HrService, BluetoothCacheMode.Cached);
        if (sr.Status != GattCommunicationStatus.Success || sr.Services.Count == 0) {
            foreach (var s in sr.Services) { try { s.Dispose(); } catch { } }
            sr = await dev.GetGattServicesForUuidAsync(HrService, BluetoothCacheMode.Uncached);
        }
        if (sr.Status == GattCommunicationStatus.AccessDenied || sr.Status == GattCommunicationStatus.ProtocolError) {
            // Some devices want a bond before they show their services. Pair with "confirm only" (no PIN), then ask again.
            // Only on connect, which the streamer starts by choosing the device; scan, probe and paired never pair.
            var p = dev.DeviceInformation.Pairing;
            if (!p.IsPaired && p.CanPair) {
                Log("pairing with the device");
                p.Custom.PairingRequested += (s, a) => a.Accept();
                var pr = await p.Custom.PairAsync(DevicePairingKinds.ConfirmOnly | DevicePairingKinds.ConfirmPinMatch);
                Log("pairing: " + pr.Status);
                sr = await dev.GetGattServicesForUuidAsync(HrService, BluetoothCacheMode.Uncached);
            }
        }
        return sr;
    }

    static async Task<Dictionary<string, object>> Connect(ulong address, string addressType) {
        await Gate.WaitAsync();
        try {
            Drop();
            Address = address;
            BluetoothLEDevice dev = null;
            string via = "address";
            // 0.2.19: a bonded watch is opened by its Windows id, which works without hearing an advert (its address is
            // random but resolvable, and Windows keeps the bond).
            var id = await BondedId(address);
            if (id != null) {
                try { using (var cts = new CancellationTokenSource(15000)) dev = await WithTimeout(BluetoothLEDevice.FromIdAsync(id), cts.Token); }
                catch (Exception ex) { Log("open by id: " + ex.Message); }
                if (dev != null) via = "bond";
            }
            if (dev == null) { using (var cts = new CancellationTokenSource(15000)) dev = await Open(address, addressType, cts.Token); }
            if (dev == null) throw new InvalidOperationException("not_found");
            Device = dev;
            dev.ConnectionStatusChanged += OnLink;
            dev.GattServicesChanged += OnServicesChanged;
            var session = await Hold(dev);
            var sr = await HrServices(dev);
            if (sr.Status == GattCommunicationStatus.AccessDenied) { Drop(); throw new InvalidOperationException("access_denied"); }
            if (sr.Status == GattCommunicationStatus.Unreachable) { Drop(); throw new InvalidOperationException("unreachable"); }
            if (sr.Status != GattCommunicationStatus.Success || sr.Services.Count == 0) { Drop(); throw new InvalidOperationException("no_service"); }
            HrSvc = sr.Services[0];
            for (int i = 1; i < sr.Services.Count; i++) { try { sr.Services[i].Dispose(); } catch { } }
            var cache = await Subscribe(false);
            if (cache != "cached" && cache != "uncached") { Drop(); throw new InvalidOperationException(cache); }
            object battery = null;
            bool batteryService = false;
            try {
                var bs = await dev.GetGattServicesForUuidAsync(BatteryService, BluetoothCacheMode.Cached);
                if (bs.Status != GattCommunicationStatus.Success || bs.Services.Count == 0) bs = await dev.GetGattServicesForUuidAsync(BatteryService, BluetoothCacheMode.Uncached);
                if (bs.Status == GattCommunicationStatus.Success && bs.Services.Count > 0) {
                    batteryService = true;
                    BatterySvc = bs.Services[0];
                    var bc = await BatterySvc.GetCharacteristicsForUuidAsync(BatteryLevel, BluetoothCacheMode.Uncached);
                    if (bc.Status == GattCommunicationStatus.Success && bc.Characteristics.Count > 0) {
                        Battery = bc.Characteristics[0];
                        var rv = await Battery.ReadValueAsync(BluetoothCacheMode.Uncached);
                        if (rv.Status == GattCommunicationStatus.Success) { var b = rv.Value.ToArray(); if (b.Length > 0 && b[0] <= 100) battery = (int)b[0]; }
                        if ((Battery.CharacteristicProperties & GattCharacteristicProperties.Notify) != 0) {
                            Battery.ValueChanged += OnBattery;
                            await Battery.WriteClientCharacteristicConfigurationDescriptorAsync(GattClientCharacteristicConfigurationDescriptorValue.Notify);
                        }
                    }
                }
            } catch (Exception ex) { Log("battery: " + ex.Message); }
            Send(Obj("type", "link", "address", AddrText(address), "connected", true, "at", Now(), "why", "connect", "session", SessionText()));
            return Obj("name", dev.Name ?? "", "battery", battery, "batteryService", batteryService, "via", via, "cache", cache, "session", session);
        } finally { Gate.Release(); }
    }

    static async Task<Dictionary<string, object>> Resubscribe() {
        await Gate.WaitAsync();
        try {
            if (Device == null) throw new InvalidOperationException("not_found");
            // first the characteristic already found; when that fails, find it again on the device itself
            var cache = await Subscribe(false);
            if (cache != "cached" && cache != "uncached") throw new InvalidOperationException(cache);
            return Obj("cache", cache, "session", SessionText());
        } finally { Gate.Release(); }
    }

    static string Str(Dictionary<string, object> m, string k) { object v; return m.TryGetValue(k, out v) ? v as string : null; }
    static int Int(Dictionary<string, object> m, string k, int dflt) {
        object v; if (!m.TryGetValue(k, out v) || v == null) return dflt;
        try { return Convert.ToInt32(v); } catch { return dflt; }
    }
    static bool Bool(Dictionary<string, object> m, string k) { object v; return m.TryGetValue(k, out v) && v is bool && (bool)v; }

    static async Task Handle(Dictionary<string, object> m) {
        object idv; m.TryGetValue("id", out idv);
        var op = Str(m, "op");
        try {
            if (op == "scan") {
                Send(Obj("id", idv, "ok", true, "devices", await Scan(Int(m, "ms", 6000))));
            } else if (op == "probe") {
                var r = await Probe(ParseAddr(m.ContainsKey("address") ? m["address"] : null), Str(m, "addressType"), Int(m, "ms", 8000));
                r["id"] = idv; r["ok"] = true;
                Send(r);
            } else if (op == "paired") {
                var r = await Paired(Bool(m, "check"));
                r["id"] = idv; r["ok"] = true;
                Send(r);
            } else if (op == "connect") {
                var r = await Connect(ParseAddr(m.ContainsKey("address") ? m["address"] : null), Str(m, "addressType"));
                Send(Obj("id", idv, "ok", true, "name", r["name"], "battery", r["battery"], "batteryService", r["batteryService"], "via", r["via"], "cache", r["cache"], "session", r["session"]));
            } else if (op == "resubscribe") {
                var r = await Resubscribe();
                Send(Obj("id", idv, "ok", true, "cache", r["cache"], "session", r["session"]));
            } else if (op == "disconnect") {
                await Gate.WaitAsync();
                try { Drop(); } finally { Gate.Release(); }
                Send(Obj("id", idv, "ok", true));
            } else {
                Send(Obj("id", idv, "ok", false, "error", "bad_params", "message", "unknown op"));
            }
        } catch (Exception e) {
            var known = new[] { "bad_params", "not_found", "no_service", "access_denied", "no_adapter", "unreachable" };
            var code = e is TimeoutException ? "timeout" : known.Contains(e.Message) ? e.Message : "failed";
            var msg = e.Message ?? code;
            Send(Obj("id", idv, "ok", false, "error", code, "message", msg.Length > 200 ? msg.Substring(0, 200) : msg));
        }
    }

    public static void Main() {
        Console.OutputEncoding = new System.Text.UTF8Encoding(false);
        Send(Obj("type", "ready"));
        string line;
        while ((line = Console.In.ReadLine()) != null) {
            line = line.Trim();
            if (line.Length == 0 || line.Length > 4000) continue;
            Dictionary<string, object> m;
            try { m = Json.Deserialize<Dictionary<string, object>>(line); } catch { continue; }
            if (m == null) continue;
            var copy = m;
            Task.Run(() => Handle(copy));
        }
        Drop();
    }
}
