using System; using System.Diagnostics; using System.IO; using System.Text; using System.Text.RegularExpressions; using System.Threading;
class G {
 static Thread Pump(Stream a, Stream b) { var t = new Thread(() => { try { a.CopyTo(b); b.Flush(); } catch { } }); t.IsBackground = true; t.Start(); return t; }
 static int Main(string[] a) {
  string c = Environment.CommandLine; int i = c.StartsWith("\"") ? c.IndexOf('"', 1) + 1 : c.IndexOf(' '); if (i < 0) i = c.Length; string rest = c.Substring(i).TrimStart(), all = rest;
  MemoryStream input = null; if (rest.Contains("update-ref") && rest.Contains("--stdin")) { input = new MemoryStream(); Console.OpenStandardInput().CopyTo(input); all += " " + Encoding.UTF8.GetString(input.ToArray()).Replace("\r", " ").Replace("\n", " "); }
  try { foreach (var h in Directory.GetFiles(@"C:\gitshim\hooks", "*.txt")) { if (!Regex.IsMatch(all.Replace("\\", "/"), File.ReadAllText(h).Trim())) continue; string b = h.Substring(0, h.Length - 4); try { File.Move(h, b + ".ran"); } catch { continue; }
   File.WriteAllText(b + ".tmp", all); File.Move(b + ".tmp", b + ".at"); for (int k = 0; k < 1200 && !File.Exists(b + ".go"); k++) Thread.Sleep(50); } } catch (DirectoryNotFoundException) { }
  var s = new ProcessStartInfo(@"C:\Program Files\Git\mingw64\bin\realgit.exe", rest); s.UseShellExecute = false; s.CreateNoWindow = true; s.RedirectStandardOutput = true; s.RedirectStandardError = true; s.RedirectStandardInput = input != null; var p = Process.Start(s);
  var o = Pump(p.StandardOutput.BaseStream, Console.OpenStandardOutput()); var e = Pump(p.StandardError.BaseStream, Console.OpenStandardError());
  if (input != null) { var x = input.ToArray(); p.StandardInput.BaseStream.Write(x, 0, x.Length); p.StandardInput.BaseStream.Flush(); p.StandardInput.Close(); }
  p.WaitForExit(); o.Join(5000); e.Join(5000); return p.ExitCode; } }
