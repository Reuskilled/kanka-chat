// Kanka Chat masaüstü: yayındaki oyun penceresini izler (PowerShell Add-Type ile derlenir, ek yerel modül gerekmez).
// Windows tam ekran oyunların görüntüsünü pencere yakalamaya vermiyor (yayında siyah). Oyun tam ekrandayken
// uygulama oyunun bulunduğu ekranı yakalar; bu dosya o ekranda gerçekten oyunun göründüğünü söyler ki
// oyun alta alınınca masaüstü ya da başka pencereler yayına gitmesin.
// Her satır: "<tam><görünür><açık>|sol,üst,sağ,alt" (ekranın fiziksel pikselleri). Pencere kapanınca "yok".
// tam: ekranı kaplayan kenarlıksız pencere; görünür: ekranda gerçekten oyun var; açık: simge durumunda değil.
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class KankaOyun {
  [StructLayout(LayoutKind.Sequential)] public struct R { public int L, T, Rt, B; }
  [StructLayout(LayoutKind.Sequential)] public struct P { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MI { public int cb; public R m; public R w; public uint f; }
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out R r);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr h, uint f);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr m, ref MI i);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(P p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  static bool dpi;
  static uint Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p; }
  // Tarayıcılar ve sıradan uygulamalar tam ekranda da pencere yakalamayla düzgün görünür (siyah sorunu sadece oyunlarda).
  // Bunlar tam ekran sayılmaz: yoksa F11 / tam ekran videoda bütün monitör yayına gidiyordu (6 Aralık 2026, Brave).
  static readonly string[] MUAF = { "brave", "chrome", "msedge", "firefox", "opera", "opera_gx", "vivaldi", "arc", "browser", "yandex", "iexplore", "chromium", "librewolf", "waterfox", "floorp",
    "explorer", "applicationframehost", "discord", "kanka chat", "obs64", "obs32", "code", "spotify", "vlc", "mpc-hc", "mpc-hc64", "mpc-be64", "potplayermini", "potplayermini64", "wmplayer",
    "winword", "excel", "powerpnt", "onenote", "notepad", "acrord32", "acrobat", "telegram", "whatsapp", "zoom", "teams", "ms-teams", "slack" };
  public static bool Muaf(string ad) { ad = (ad ?? "").ToLowerInvariant(); foreach (string x in MUAF) if (ad == x) return true; return false; }
  static long muafH = -1; static bool muafV;
  static bool MuafPencere(IntPtr h) {
    if (h.ToInt64() == muafH) return muafV; muafH = h.ToInt64(); muafV = false;
    try { muafV = Muaf(System.Diagnostics.Process.GetProcessById((int)Pid(h)).ProcessName); } catch { }
    return muafV;
  }

  public static string Once(long hv) {
    if (!dpi) { try { SetProcessDPIAware(); } catch { } dpi = true; }
    IntPtr h = new IntPtr(hv);
    if (!IsWindow(h)) return "yok";
    R r; GetWindowRect(h, out r);
    MI mi = new MI(); mi.cb = Marshal.SizeOf(typeof(MI));
    GetMonitorInfo(MonitorFromWindow(h, 2), ref mi);
    R m = mi.m;
    // Tam ekran: simge durumunda değil, kenarlıksız (başlık çubuğu yok) ve bulunduğu ekranın tamamını kaplıyor.
    // Başlık çubuğu olan büyütülmüş normal pencereler (tarayıcı vb.) sayılmaz.
    const int WS_CAPTION = 0x00C00000;
    bool caption = (GetWindowLong(h, -16) & WS_CAPTION) == WS_CAPTION;
    bool shown = IsWindowVisible(h) && !IsIconic(h);
    bool full = shown && !caption && !MuafPencere(h) && r.L <= m.L && r.T <= m.T && r.Rt >= m.Rt && r.B >= m.B;
    // Görünür: ekranın beş noktasından en az dördünde en üstteki pencere oyunun kendisi (tıklanamaz katmanlar sayılmaz)
    int seen = 0; uint gp = Pid(h);
    if (full) {
      int W = m.Rt - m.L, H = m.B - m.T;
      int[] xs = { 1, 1, 3, 3, 2 }, ys = { 1, 3, 1, 3, 2 };
      for (int i = 0; i < 5; i++) {
        P p; p.X = m.L + W * xs[i] / 4; p.Y = m.T + H * ys[i] / 4;
        IntPtr w = WindowFromPoint(p);
        if (w != IntPtr.Zero && Pid(GetAncestor(w, 2)) == gp) seen++;
      }
    }
    bool vis = full && seen >= 4;
    return (full ? "1" : "0") + (vis ? "1" : "0") + (shown ? "1" : "0") + "|" + m.L + "," + m.T + "," + m.Rt + "," + m.B;
  }

  // Değişince (ve en geç 4 saniyede bir) satır yazar; pencere kapanınca "yok" yazıp çıkar
  public static void Run(long hv) {
    string last = null; int same = 0;
    while (true) {
      string s = Once(hv);
      if (s != last || ++same >= 20) { Console.Out.WriteLine(s); Console.Out.Flush(); last = s; same = 0; }
      if (s == "yok") return;
      Thread.Sleep(200);
    }
  }
}
