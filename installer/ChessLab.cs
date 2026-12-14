// ChessLab.exe: Chess Lab in the Windows notification area.
//
// Starts the server (node app\server\dist\server.js) with no window, opens the web app in the
// browser once it answers, and stops the server when you quit. The server watches a pipe held by
// this program, so it stops too if this program is ended some other way.
//
//   ChessLab.exe                start, or if already running just open the browser
//   ChessLab.exe --background   start without opening the browser (start at sign-in)
//   ChessLab.exe --quit         ask a running one to quit, and wait for it (the installer uses it)
//
// Compiled by scripts/build-installer.ts with the C# compiler that is part of Windows (C# 5).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Reflection;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: AssemblyTitle("Chess Lab")]
[assembly: AssemblyProduct("Chess Lab")]

static class Program
{
    const string RunningName = @"Local\ChessLab.Running";
    const string OpenName = @"Local\ChessLab.Open";
    const string QuitName = @"Local\ChessLab.Quit";

    [STAThread]
    static int Main(string[] args)
    {
        bool quit = Array.IndexOf(args, "--quit") >= 0;
        bool background = Array.IndexOf(args, "--background") >= 0;
        using (var open = new EventWaitHandle(false, EventResetMode.AutoReset, OpenName))
        using (var stop = new EventWaitHandle(false, EventResetMode.AutoReset, QuitName))
        using (var running = new Mutex(false, RunningName))
        {
            if (!TryTake(running, 0))
            {
                if (!quit)
                {
                    if (!background) open.Set();
                    return 0;
                }
                stop.Set();
                bool gone = TryTake(running, 15000);
                if (gone) running.ReleaseMutex();
                return gone ? 0 : 1;
            }
            try
            {
                if (quit) return 0;
                Application.EnableVisualStyles();
                using (var tray = new Tray(open, stop, !background))
                {
                    if (tray.Start()) Application.Run();
                }
                return 0;
            }
            finally
            {
                running.ReleaseMutex();
            }
        }
    }

    static bool TryTake(Mutex mutex, int ms)
    {
        try { return mutex.WaitOne(ms); }
        catch (AbandonedMutexException) { return true; }
    }
}

sealed class Tray : IDisposable
{
    readonly string home = AppDomain.CurrentDomain.BaseDirectory;
    readonly string logPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Chess Lab", "server.log");
    readonly EventWaitHandle open, stop;
    readonly object logLock = new object();
    readonly NotifyIcon icon = new NotifyIcon();
    readonly Control ui = new Control();
    bool openWhenReady;
    volatile bool quitting;
    volatile bool ready;
    Process server;
    StreamWriter log;

    public Tray(EventWaitHandle open, EventWaitHandle stop, bool openWhenReady)
    {
        this.open = open;
        this.stop = stop;
        this.openWhenReady = openWhenReady;
        var handle = ui.Handle; // created here, so other threads can hand work to this one
    }

    /// <summary>%APPDATA%\Chess Lab\config.json, or nothing when it isn't there or can't be read.</summary>
    static Dictionary<string, object> Settings()
    {
        try
        {
            string path = Environment.GetEnvironmentVariable("CHESS_LAB_CONFIG");
            if (string.IsNullOrEmpty(path)) path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Chess Lab", "config.json");
            return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(path)) ?? new Dictionary<string, object>();
        }
        catch { return new Dictionary<string, object>(); }
    }

    static string Address()
    {
        int port;
        object set;
        if (!int.TryParse(Environment.GetEnvironmentVariable("CHESS_LAB_PORT"), out port) || port < 1)
            port = Settings().TryGetValue("port", out set) && set is int ? (int)set : 8960;
        return "http://127.0.0.1:" + port;
    }

    public bool Start()
    {
        string node = Path.Combine(home, @"node\node.exe");
        string script = Path.Combine(home, @"app\server\dist\server.js");
        if (!File.Exists(node) || !File.Exists(script))
        {
            Say("Chess Lab's files are missing. Install it again.");
            return false;
        }
        Directory.CreateDirectory(Path.GetDirectoryName(logPath));
        log = new StreamWriter(logPath, false) { AutoFlush = true };

        var menu = new ContextMenuStrip();
        menu.Items.Add("Open Chess Lab", null, delegate { OpenApp(); }).Font = new System.Drawing.Font(menu.Font, System.Drawing.FontStyle.Bold);
        menu.Items.Add("Open games folder", null, delegate { OpenFolder(); });
        menu.Items.Add("Show log", null, delegate { Run("notepad.exe", "\"" + logPath + "\""); });
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Quit", null, delegate { Quit(); });
        icon.Icon = System.Drawing.Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        icon.Text = "Chess Lab";
        icon.ContextMenuStrip = menu;
        icon.MouseClick += delegate(object sender, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenApp(); };
        icon.Visible = true;

        var info = new ProcessStartInfo(node, "\"" + script + "\"")
        {
            WorkingDirectory = Path.Combine(home, "app"),
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        info.EnvironmentVariables["CHESS_LAB_PARENT"] = "stdin";
        server = new Process { StartInfo = info, EnableRaisingEvents = true };
        server.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) { Log(e.Data); };
        server.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) { Log(e.Data); };
        server.Exited += delegate { Later(ServerStopped); };
        server.Start();
        server.BeginOutputReadLine();
        server.BeginErrorReadLine();

        InBackground(WaitUntilReady);
        InBackground(delegate { while (open.WaitOne()) Later(OpenApp); });
        InBackground(delegate { stop.WaitOne(); Later(Quit); });
        return true;
    }

    void WaitUntilReady()
    {
        string health = Address() + "/api/health";
        for (int i = 0; i < 150 && !quitting; i++)
        {
            try
            {
                using (var web = new WebClient { Proxy = null })
                {
                    if (web.DownloadString(health).Contains("\"chess-lab\""))
                    {
                        ready = true;
                        Later(delegate { if (openWhenReady) OpenApp(); });
                        return;
                    }
                }
            }
            catch (WebException) { }
            Thread.Sleep(200);
        }
    }

    void ServerStopped()
    {
        if (quitting) return;
        quitting = true;
        icon.Visible = false;
        Say("The Chess Lab server stopped. If another program uses its port, set \"port\" in the settings file.\n\nThe log is at " + logPath);
        Application.Exit();
    }

    void OpenApp()
    {
        // Asked for before the server answers: opened as soon as it does.
        if (ready) Run(Address(), null);
        else openWhenReady = true;
    }

    void OpenFolder()
    {
        object dir;
        if (Settings().TryGetValue("dataDir", out dir) && dir is string && Directory.Exists((string)dir)) Run("explorer.exe", "\"" + dir + "\"");
        else OpenApp();
    }

    void Quit()
    {
        if (quitting) return;
        quitting = true;
        icon.Visible = false;
        try
        {
            server.StandardInput.Close(); // the server stops when this pipe closes
            if (!server.WaitForExit(5000)) server.Kill();
        }
        catch (InvalidOperationException) { }
        catch (IOException) { }
        Application.Exit();
    }

    void Log(string line)
    {
        if (line == null) return;
        lock (logLock)
        {
            try { log.WriteLine(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line); }
            catch (ObjectDisposedException) { }
        }
    }

    void Later(Action action)
    {
        try { ui.BeginInvoke(action); }
        catch (InvalidOperationException) { }
    }

    static void InBackground(ThreadStart work)
    {
        new Thread(work) { IsBackground = true }.Start();
    }

    static void Run(string file, string arguments)
    {
        try { Process.Start(new ProcessStartInfo(file, arguments ?? "") { UseShellExecute = true }); }
        catch (Exception e) { Say("Could not open " + file + ": " + e.Message); }
    }

    static void Say(string text)
    {
        MessageBox.Show(text, "Chess Lab", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    public void Dispose()
    {
        icon.Dispose();
        ui.Dispose();
        if (log != null) lock (logLock) log.Dispose();
    }
}
