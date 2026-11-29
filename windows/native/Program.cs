using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace LanDrop
{
    public class DesktopAppContext : ApplicationContext, IDesktopHost
    {
        private const int WM_HOTKEY = 0x0312;
        private const int HOTKEY_ID = 0x4C44;
        private const uint MOD_ALT = 0x0001;
        private const uint MOD_CONTROL = 0x0002;
        private const uint VK_S = 0x53;

        [DllImport("user32.dll")]
        private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

        [DllImport("user32.dll")]
        private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

        private class HotkeyWindow : NativeWindow
        {
            private readonly Action _onHotkey;
            public HotkeyWindow(Action onHotkey)
            {
                _onHotkey = onHotkey;
                CreateHandle(new CreateParams());
            }
            protected override void WndProc(ref Message m)
            {
                if (m.Msg == WM_HOTKEY && m.WParam.ToInt32() == HOTKEY_ID && _onHotkey != null)
                    _onHotkey();
                base.WndProc(ref m);
            }
        }

        private readonly LanDropServer _server;
        private readonly NotifyIcon _tray;
        private readonly HotkeyWindow _hotkeyWin;
        private readonly SynchronizationContext _uiSync;
        private readonly CancellationTokenSource _pipeCts = new CancellationTokenSource();

        public DesktopAppContext(LanDropServer server, bool openWindow, List<string> initialSendPaths)
        {
            _server = server;
            _uiSync = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();

            Icon appIcon = LoadTrayIcon();
            _tray = new NotifyIcon
            {
                Icon = appIcon,
                Text = "LanDrop 局传 v3.0 (" + server.Config.deviceName + ")",
                Visible = true,
                ContextMenuStrip = BuildMenu()
            };
            _tray.DoubleClick += (s, e) => OpenAppWindow();

            _hotkeyWin = new HotkeyWindow(SendClipboardViaHotkey);
            RegisterHotKey(_hotkeyWin.Handle, HOTKEY_ID, MOD_CONTROL | MOD_ALT, VK_S);

            Task.Run(() => ListenSingleInstancePipe(_pipeCts.Token));

            if (openWindow) OpenAppWindow();
            if (initialSendPaths != null && initialSendPaths.Count > 0)
            {
                Task.Run(async () =>
                {
                    await Task.Delay(500);
                    await HandleExternalSendAsync(initialSendPaths);
                });
            }
        }

        private Icon LoadTrayIcon()
        {
            try
            {
                string icoPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "icon.ico");
                if (File.Exists(icoPath)) return new Icon(icoPath);
                icoPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "build", "icon.ico");
                if (File.Exists(icoPath)) return new Icon(icoPath);
            }
            catch { }

            using (var bmp = new Bitmap(32, 32))
            using (var g = Graphics.FromImage(bmp))
            using (var b = new SolidBrush(Color.FromArgb(10, 89, 247)))
            using (var p = new Pen(Color.White, 3))
            {
                g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                g.FillEllipse(b, 1, 1, 30, 30);
                g.DrawLine(p, 16, 23, 16, 9);
                g.DrawLine(p, 10, 15, 16, 9);
                g.DrawLine(p, 22, 15, 16, 9);
                return Icon.FromHandle(bmp.GetHicon());
            }
        }

        private ContextMenuStrip BuildMenu()
        {
            var menu = new ContextMenuStrip();
            menu.Items.Add("打开 LanDrop 主界面", null, (s, e) => OpenAppWindow());
            menu.Items.Add("⚡ 立即发送剪贴板 (Ctrl+Alt+S)", null, (s, e) => SendClipboardViaHotkey());
            menu.Items.Add("打开文件保存目录", null, (s, e) =>
            {
                Directory.CreateDirectory(_server.Config.saveDir);
                Process.Start("explorer.exe", "\"" + _server.Config.saveDir + "\"");
            });
            menu.Items.Add("复制手机扫码链接", null, (s, e) =>
            {
                RunOnSta(() => Clipboard.SetText(_server.LanUrl));
                NotifyBalloon("LanDrop 局传", "已复制连接地址：" + _server.LanUrl);
            });
            menu.Items.Add(new ToolStripSeparator());

            var autoCopyItem = new ToolStripMenuItem("收到手机文字自动写入剪贴板") { CheckOnClick = true, Checked = _server.Config.autoCopyText };
            autoCopyItem.Click += (s, e) =>
            {
                _server.Config.autoCopyText = autoCopyItem.Checked;
                ConfigManager.Save(_server.Config);
            };
            menu.Items.Add(autoCopyItem);

            var ctxItem = new ToolStripMenuItem("资源管理器右键「用 LanDrop 发送」") { CheckOnClick = true, Checked = _server.Config.contextMenuEnabled };
            ctxItem.Click += (s, e) =>
            {
                bool ok = SetContextMenu(ctxItem.Checked);
                _server.Config.contextMenuEnabled = ok;
                ctxItem.Checked = ok;
                ConfigManager.Save(_server.Config);
                NotifyBalloon("LanDrop 局传", ok ? "已添加到 Windows 右键菜单" : "已移除右键菜单");
            };
            menu.Items.Add(ctxItem);

            menu.Items.Add("放行 Windows 防火墙端口", null, (s, e) => SetupFirewallRule());

            var startupItem = new ToolStripMenuItem("开机自动启动") { CheckOnClick = true, Checked = IsAutoStartEnabled() };
            startupItem.Click += (s, e) => SetAutoStart(startupItem.Checked);
            menu.Items.Add(startupItem);

            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出 LanDrop", null, (s, e) => ExitApp());
            return menu;
        }

        private void OpenAppWindow()
        {
            string url = _server.LocalUrl;
            string[] browsers = {
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Google\Chrome\Application\chrome.exe"
            };
            string found = browsers.FirstOrDefault(File.Exists);
            try
            {
                if (found != null)
                {
                    Process.Start(new ProcessStartInfo
                    {
                        FileName = found,
                        Arguments = string.Format("--app={0} --window-size=1220,800", url),
                        UseShellExecute = false
                    });
                }
                else
                {
                    Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
                }
            }
            catch { }
        }

        private void SendClipboardViaHotkey()
        {
            byte[] pngBytes = null;
            string text = null;
            RunOnSta(() =>
            {
                try
                {
                    if (Clipboard.ContainsImage())
                    {
                        using (var img = Clipboard.GetImage())
                        using (var ms = new MemoryStream())
                        {
                            if (img != null)
                            {
                                img.Save(ms, ImageFormat.Png);
                                pngBytes = ms.ToArray();
                            }
                        }
                    }
                    else if (Clipboard.ContainsText())
                    {
                        text = Clipboard.GetText();
                    }
                }
                catch { }
            });

            if (pngBytes != null && pngBytes.Length > 0)
            {
                string name = "快捷截图_" + DateTime.Now.ToString("HHmmss") + ".png";
                _server.SendLocalImageBytesAsync(pngBytes, name, new List<string> { "all" });
                NotifyBalloon("LanDrop 快捷键快传", "已发送剪贴板截图至已连接/已发现设备");
            }
            else if (!string.IsNullOrWhiteSpace(text))
            {
                _server.SendLocalTextAsync(text, new List<string> { "all" });
                string prev = text.Trim();
                if (prev.Length > 40) prev = prev.Substring(0, 40) + "…";
                NotifyBalloon("LanDrop 快捷键快传", "已发送剪贴板文字：" + prev);
            }
            else
            {
                NotifyBalloon("LanDrop 局传", "当前剪贴板为空，没有可发送的文字或截图");
            }
        }

        private void SetupFirewallRule()
        {
            string exe = Process.GetCurrentProcess().MainModule.FileName;
            string psScript = string.Join("\n", new[]
            {
                "netsh advfirewall firewall delete rule name=\"LanDrop HTTP Transfer (TCP 45889)\" | Out-Null",
                "netsh advfirewall firewall delete rule name=\"LanDrop UDP Discovery (UDP 45888)\" | Out-Null",
                "netsh advfirewall firewall delete rule name=\"LanDrop App\" | Out-Null",
                "netsh advfirewall firewall add rule name=\"LanDrop HTTP Transfer (TCP 45889)\" dir=in action=allow protocol=TCP localport=45889 profile=any | Out-Null",
                "netsh advfirewall firewall add rule name=\"LanDrop UDP Discovery (UDP 45888)\" dir=in action=allow protocol=UDP localport=45888 profile=any | Out-Null",
                string.Format("netsh advfirewall firewall add rule name=\"LanDrop App\" dir=in action=allow program=\"{0}\" profile=any | Out-Null", exe)
            });
            string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(psScript));
            try
            {
                var p = Process.Start(new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = "-NoProfile -EncodedCommand " + encoded,
                    Verb = "runas",
                    WindowStyle = ProcessWindowStyle.Hidden,
                    UseShellExecute = true
                });
                if (p != null)
                {
                    Task.Run(() =>
                    {
                        p.WaitForExit();
                        NotifyBalloon("LanDrop 防火墙已放行", "已允许所有网络（专用/公用）访问 45888/45889 端口");
                    });
                }
            }
            catch
            {
                MessageBox.Show("防火墙放行被取消，请点击管理员权限提示中的「是」。", "LanDrop 局传", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private bool IsAutoStartEnabled()
        {
            try
            {
                using (var k = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", false))
                    return k != null && k.GetValue("LanDrop") != null;
            }
            catch { return false; }
        }

        private void SetAutoStart(bool enable)
        {
            try
            {
                using (var k = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true))
                {
                    if (k == null) return;
                    if (enable) k.SetValue("LanDrop", "\"" + Process.GetCurrentProcess().MainModule.FileName + "\" --no-open");
                    else k.DeleteValue("LanDrop", false);
                }
            }
            catch { }
        }

        private async Task HandleExternalSendAsync(List<string> paths)
        {
            var res = await _server.SendLocalPathsMultiPeerAsync(paths, new List<string> { "all" }, "所有已连接设备");
            if (res != null)
            {
                NotifyBalloon("LanDrop 零拷贝快传", "已极速推送 " + res["fileCount"] + " 个文件，等待对方接收");
                OpenAppWindow();
            }
        }

        private async Task ListenSingleInstancePipe(CancellationToken ct)
        {
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    using (var pipe = new NamedPipeServerStream("LanDropSingleInstancePipe", PipeDirection.In, 4, PipeTransmissionMode.Byte, PipeOptions.Asynchronous))
                    {
                        await pipe.WaitForConnectionAsync(ct);
                        using (var sr = new StreamReader(pipe, Encoding.UTF8))
                        {
                            string line = await sr.ReadToEndAsync();
                            if (line == "OPEN")
                            {
                                _uiSync.Post(o => OpenAppWindow(), null);
                            }
                            else if (line.StartsWith("SEND:"))
                            {
                                var paths = line.Substring(5).Split(new[] { '\n' }, StringSplitOptions.RemoveEmptyEntries).ToList();
                                await HandleExternalSendAsync(paths);
                            }
                        }
                    }
                }
                catch
                {
                    if (ct.IsCancellationRequested) break;
                    Thread.Sleep(200);
                }
            }
        }

        private void RunOnSta(Action action)
        {
            if (Thread.CurrentThread.GetApartmentState() == ApartmentState.STA)
            {
                action();
                return;
            }
            var ev = new ManualResetEventSlim(false);
            _uiSync.Post(o =>
            {
                try { action(); }
                finally { ev.Set(); }
            }, null);
            ev.Wait(120000);
        }

        // ===== IDesktopHost Implementation =====
        public void OnInboundText(string senderName, string content)
        {
            RunOnSta(() =>
            {
                try { Clipboard.SetText(content); } catch { }
            });
            string prev = content.Length > 48 ? content.Substring(0, 48) + "…" : content;
            NotifyBalloon("已自动复制来自 " + senderName + " 的文字", prev);
        }

        public string ReadClipboardText()
        {
            string res = "";
            RunOnSta(() =>
            {
                try { if (Clipboard.ContainsText()) res = Clipboard.GetText(); } catch { }
            });
            return res;
        }

        public List<string> PickFiles()
        {
            var list = new List<string>();
            RunOnSta(() =>
            {
                using (var dlg = new OpenFileDialog { Title = "选择要发送的文件（零拷贝极速推送）", Multiselect = true })
                {
                    if (dlg.ShowDialog() == DialogResult.OK)
                        list.AddRange(dlg.FileNames);
                }
            });
            return list;
        }

        public List<string> PickFolder()
        {
            var list = new List<string>();
            RunOnSta(() =>
            {
                using (var dlg = new FolderBrowserDialog { Description = "选择要整目录发送的文件夹（零拷贝保留目录结构）" })
                {
                    if (dlg.ShowDialog() == DialogResult.OK && !string.IsNullOrEmpty(dlg.SelectedPath))
                        list.Add(dlg.SelectedPath);
                }
            });
            return list;
        }

        public bool SetContextMenu(bool enable)
        {
            try
            {
                string exe = Process.GetCurrentProcess().MainModule.FileName;
                string[] roots = { @"Software\Classes\*\shell\LanDropSend", @"Software\Classes\Directory\shell\LanDropSend" };
                foreach (var r in roots)
                {
                    if (enable)
                    {
                        using (var k = Registry.CurrentUser.CreateSubKey(r))
                        {
                            k.SetValue("", "用 LanDrop 局传发送");
                            k.SetValue("Icon", exe);
                        }
                        using (var cmd = Registry.CurrentUser.CreateSubKey(r + @"\command"))
                        {
                            cmd.SetValue("", "\"" + exe + "\" --send \"%1\"");
                        }
                    }
                    else
                    {
                        Registry.CurrentUser.DeleteSubKeyTree(r, false);
                    }
                }
                return enable;
            }
            catch { return false; }
        }

        public void OpenExternal(string url)
        {
            try { Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true }); } catch { }
        }

        public void NotifyBalloon(string title, string text)
        {
            _uiSync.Post(o =>
            {
                try { _tray.ShowBalloonTip(2500, title, text, ToolTipIcon.Info); } catch { }
            }, null);
        }

        private void ExitApp()
        {
            try { UnregisterHotKey(_hotkeyWin.Handle, HOTKEY_ID); } catch { }
            try { _pipeCts.Cancel(); } catch { }
            try { _tray.Visible = false; _tray.Dispose(); } catch { }
            _server.Stop();
            ExitThread();
        }
    }

    public static class Program
    {
        private static void ForwardToExistingInstance(List<string> sendPaths)
        {
            try
            {
                using (var pipe = new NamedPipeClientStream(".", "LanDropSingleInstancePipe", PipeDirection.Out))
                {
                    pipe.Connect(1500);
                    using (var sw = new StreamWriter(pipe, Encoding.UTF8))
                    {
                        if (sendPaths.Count > 0) sw.Write("SEND:" + string.Join("\n", sendPaths));
                        else sw.Write("OPEN");
                    }
                }
            }
            catch { }
        }

        [STAThread]
        public static void Main(string[] args)
        {
            bool headless = args.Any(a => a == "--headless" || a == "--no-tray");
            bool noOpen = args.Any(a => a == "--no-open") || headless;
            var sendPaths = new List<string>();
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--send" && i + 1 < args.Length && (File.Exists(args[i + 1]) || Directory.Exists(args[i + 1])))
                {
                    sendPaths.Add(args[i + 1]);
                    i++;
                }
            }

            bool isNewInstance = true;
            Mutex mutex = null;
            if (!headless)
            {
                mutex = new Mutex(true, "Local\\LanDropDesktopSingleInstanceMutex", out isNewInstance);
                if (!isNewInstance)
                {
                    ForwardToExistingInstance(sendPaths);
                    return;
                }
            }

            try
            {
                var config = ConfigManager.Load();
                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string publicDir = Directory.Exists(Path.Combine(baseDir, "public"))
                    ? Path.Combine(baseDir, "public")
                    : Path.GetFullPath(Path.Combine(baseDir, "..", "public"));

                if (headless)
                {
                    var server = new LanDropServer(config, publicDir, null);
                    server.Start();
                    Console.WriteLine("LANDROP_NATIVE_READY port=" + config.port + " discovery=" + config.discoveryPort);
                    var stopEv = new ManualResetEventSlim(false);
                    Console.CancelKeyPress += (s, e) => { e.Cancel = true; stopEv.Set(); };
                    stopEv.Wait();
                    server.Stop();
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);

                DesktopAppContext appCtx = null;
                LanDropServer srv = null;
                try
                {
                    // Create late-bound host proxy so server can call into DesktopAppContext
                    var proxy = new LateHostProxy();
                    srv = new LanDropServer(config, publicDir, proxy);
                    srv.Start();
                    appCtx = new DesktopAppContext(srv, !noOpen, sendPaths);
                    proxy.Target = appCtx;
                    Application.Run(appCtx);
                }
                catch (Exception ex)
                {
                    MessageBox.Show("LanDrop 启动失败（端口 " + config.port + " 可能已被占用）：\n" + ex.Message, "LanDrop 局传", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            }
            finally
            {
                if (mutex != null) try { mutex.ReleaseMutex(); mutex.Dispose(); } catch { }
            }
        }

        private class LateHostProxy : IDesktopHost
        {
            public IDesktopHost Target;
            public void OnInboundText(string s, string c) { if (Target != null) Target.OnInboundText(s, c); }
            public string ReadClipboardText() { return Target != null ? Target.ReadClipboardText() : ""; }
            public List<string> PickFiles() { return Target != null ? Target.PickFiles() : new List<string>(); }
            public List<string> PickFolder() { return Target != null ? Target.PickFolder() : new List<string>(); }
            public bool SetContextMenu(bool e) { return Target != null && Target.SetContextMenu(e); }
            public void OpenExternal(string u) { if (Target != null) Target.OpenExternal(u); }
            public void NotifyBalloon(string t, string c) { if (Target != null) Target.NotifyBalloon(t, c); }
        }
    }
}
