// License: Apache-2.0
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media.Imaging;

internal static class Launcher
{
    static readonly string History = Path.Combine(Environment.GetFolderPath(
        Environment.SpecialFolder.LocalApplicationData), "BabelLauncher", "recent.txt");
    static readonly string Terminal = Path.Combine(Environment.GetFolderPath(
        Environment.SpecialFolder.LocalApplicationData), @"Microsoft\WindowsApps\wt.exe");
    static readonly Assembly App = Assembly.GetExecutingAssembly();
    static string node, cli, home;
    static Window window;
    static ComboBox folder;
    static TextBlock notice, result;
    static CheckBox remember;
    static int revision;

    // Only installer-bound executable paths are ever command arguments. The selected
    // folder is the child working directory, never parsed as a command or WT action.
    static string Quote(string path)
    {
        if (!Path.IsPathRooted(path) || path.IndexOfAny(new[] { '"', ';', '\r', '\n' }) >= 0)
            throw new InvalidOperationException("Install paths must be absolute and cannot contain semicolons.");
        return "\"" + path + "\"";
    }

    static string Project(string text)
    {
        string value = text.Trim().Trim('"');
        if (value.Length < 3 || value[1] != ':' || (value[2] != '\\' && value[2] != '/'))
            throw new ArgumentException("Choose a local project folder using its full path.");
        string path = Path.GetFullPath(value);
        if (!Directory.Exists(path)) throw new DirectoryNotFoundException("Choose an existing project folder.");
        return path;
    }

    static ProcessStartInfo Command(string path, string action)
    {
        if (!File.Exists(node) || !File.Exists(cli))
            throw new FileNotFoundException("Babel CLI or Node.js is missing. Reinstall the CLI and rebuild the launcher.");
        string args = Quote(cli);
        if (action == "Setup") args += " setup";
        if (action == "Status") args += " provider status --json";
        var info = new ProcessStartInfo(node, args) { UseShellExecute = false, WorkingDirectory = path };
        if (action == "Status")
        {
            info.CreateNoWindow = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
        }
        else if (File.Exists(Terminal))
        {
            info.FileName = Terminal;
            info.Arguments = "-w new new-tab -d . --title Babel --suppressApplicationTitle --tabColor #8EA9FF "
                + Quote(node) + " " + args;
        }
        if (action == "Resume")
        {
            info.EnvironmentVariables.Remove("BABEL_SKIP_RESUME_PICKER");
            info.EnvironmentVariables.Remove("BABEL_RESUME_SESSION");
            info.EnvironmentVariables["BABEL_RESUME_PICKER"] = "1";
        }
        return info;
    }

    static string Check(string path)
    {
        using (var child = Process.Start(Command(path, "Status")))
        {
            var output = child.StandardOutput.ReadToEndAsync();
            child.BeginErrorReadLine();
            if (!child.WaitForExit(15000))
            {
                child.Kill();
                return "Setup check timed out. Try again.";
            }
            if (child.ExitCode != 0) return "Setup check failed. Open Babel for details.";
            var data = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(output.Result);
            switch (data["reason"] as string)
            {
                case "ready_unverified": return "Configured. Authentication and model access unverified.";
                case "credential_missing": return "A key is missing. Choose Provider setup.";
                case "setup_required": return "Choose Provider setup to connect a model.";
                case "offline_blocked": return "Offline mode blocks this provider.";
                default: return "Connection needs attention. Open Babel for details.";
            }
        }
    }

    static async void OnCheck(object sender, RoutedEventArgs e)
    {
        var button = (Button)sender;
        int request = revision;
        button.IsEnabled = false;
        result.Text = "Checking local setup…";
        try
        {
            string path = Project(folder.Text);
            string message = await Task.Run(() => Check(path));
            if (revision == request) result.Text = message;
        }
        catch { if (revision == request) result.Text = "Cannot check this folder. Verify the folder and CLI installation."; }
        finally { button.IsEnabled = true; }
    }

    static void Open(string path, string action)
    {
        using (var process = Process.Start(Command(path, action)))
        {
            if (process == null) throw new InvalidOperationException("Could not start Babel.");
            if (process.WaitForExit(200) && process.ExitCode != 0)
                throw new InvalidOperationException("Launch failed. Check Windows Terminal and the Babel CLI.");
        }
    }

    static void OnOpen(object sender, RoutedEventArgs e)
    {
        try
        {
            string path = Project(folder.Text);
            Open(path, ((Button)sender).Name);
            if (remember.IsChecked == true)
            {
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(History));
                    File.WriteAllLines(History, new[] { path }.Concat(folder.Items.Cast<string>())
                        .Distinct(StringComparer.OrdinalIgnoreCase).Take(6));
                }
                catch { notice.Text = "Babel started. Could not save recent folders."; return; }
            }
            window.Close();
        }
        catch (Exception ex) { notice.Text = ex.Message; }
    }

    static void Show(string initial)
    {
        using (var stream = App.GetManifestResourceStream("Window.xaml"))
            window = (Window)XamlReader.Load(stream);
        var icon = new BitmapImage();
        icon.BeginInit();
        icon.CacheOption = BitmapCacheOption.OnLoad;
        using (var png = App.GetManifestResourceStream("Mark.png"))
        {
            icon.StreamSource = png;
            icon.EndInit();
        }
        window.Icon = icon;
        ((Image)window.FindName("Mark")).Source = icon;
        folder = (ComboBox)window.FindName("Folder");
        notice = (TextBlock)window.FindName("Notice");
        result = (TextBlock)window.FindName("Result");
        remember = (CheckBox)window.FindName("Remember");
        if (File.Exists(History))
        {
            try
            {
                foreach (string line in File.ReadLines(History).Take(6)) folder.Items.Add(line);
                remember.IsChecked = true;
            }
            catch { notice.Text = "Recent folders unavailable."; }
        }
        folder.Text = initial ?? (folder.Items.Count == 0 ? home : (string)folder.Items[0]);
        folder.AddHandler(TextBox.TextChangedEvent, new TextChangedEventHandler(delegate {
            revision++;
            result.Text = "In Babel, press F2 for the task guide.";
            notice.Text = "";
        }));
        remember.Unchecked += delegate {
            try { string current = folder.Text; File.Delete(History); folder.Items.Clear(); folder.Text = current; }
            catch { notice.Text = "Could not clear recent folders."; }
        };
        ((Button)window.FindName("Browse")).Click += delegate {
            using (var picker = new System.Windows.Forms.FolderBrowserDialog())
            {
                picker.Description = "Choose a Babel project";
                picker.ShowNewFolderButton = false;
                picker.SelectedPath = folder.Text;
                if (picker.ShowDialog() == System.Windows.Forms.DialogResult.OK) folder.Text = picker.SelectedPath;
            }
        };
        foreach (string name in new[] { "Start", "Setup", "Resume" })
            ((Button)window.FindName(name)).Click += OnOpen;
        ((Button)window.FindName("Status")).Click += OnCheck;
        window.KeyDown += (s, e) => {
            if (e.Key == System.Windows.Input.Key.Escape && !folder.IsDropDownOpen) window.Close();
        };
        window.ContentRendered += delegate { folder.Focus(); };
        new Application().Run(window);
    }

    [STAThread]
    public static int Main(string[] args)
    {
        try
        {
            using (var reader = new StreamReader(App.GetManifestResourceStream("Paths")))
            {
                node = reader.ReadLine();
                cli = reader.ReadLine();
                home = reader.ReadLine();
            }
            bool direct = args.Length > 0 && args[0] == "--open";
            int index = direct ? 1 : 0;
            if (args.Length > index + 1) throw new ArgumentException("Usage: BabelLauncher.exe [--open] [folder]");
            string initial = args.Length > index ? args[index] : null;
            if (direct) Open(Project(initial ?? home), "Start");
            else Show(initial);
            return 0;
        }
        catch (Exception ex)
        {
            MessageBox.Show(ex.Message, "Babel Launcher", MessageBoxButton.OK, MessageBoxImage.Error);
            return 1;
        }
    }
}
