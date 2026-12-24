using System; using System.Collections.Generic; using System.Drawing; using System.Drawing.Imaging; using System.Runtime.InteropServices; using System.Text;
class P {
 delegate bool E(IntPtr h, IntPtr l); [DllImport("user32.dll")] static extern bool EnumWindows(E e, IntPtr l); [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, E e, IntPtr l);
 [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n); [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); [DllImport("user32.dll")] static extern int GetSystemMetrics(int i); [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
 static string T(IntPtr h) { var s = new StringBuilder(600); GetWindowText(h, s, 600); return s.ToString(); } static string C(IntPtr h) { var s = new StringBuilder(200); GetClassName(h, s, 200); return s.ToString(); }
 [STAThread] static int Main(string[] a) { SetProcessDPIAware(); int n = 0;
  if (a[0] == "shot") { using (var b = new Bitmap(GetSystemMetrics(0), GetSystemMetrics(1))) { using (var g = Graphics.FromImage(b)) g.CopyFromScreen(0, 0, 0, 0, b.Size); b.Save(a[1], ImageFormat.Png); } return 0; }
  EnumWindows((h, l) => { if (!IsWindowVisible(h)) return true; uint p; GetWindowThreadProcessId(h, out p); string t = T(h), c = C(h);
   if (a[0] == "list" && p == uint.Parse(a[1])) { var parts = new List<string>(); EnumChildWindows(h, (x, y) => { var s = T(x); if (s != "") parts.Add(s); return true; }, IntPtr.Zero); Console.WriteLine(c + "|" + t + "|" + string.Join(" / ", parts).Replace("\r", " ").Replace("\n", " ")); n++; }
   if (a[0] == "close" && t.Contains(a[1]) && (c == "ConsoleWindowClass" || c == "mintty" || c == "CASCADIA_HOSTING_WINDOW_CLASS")) { PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); Console.WriteLine("closed " + c + "|" + t); n++; }
   if (a[0] == "all") Console.WriteLine(p + "|" + c + "|" + t); return true; }, IntPtr.Zero); return n > 0 || a[0] == "all" ? 0 : 3; } }
