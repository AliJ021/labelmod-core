using System;
using System.IO;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

[assembly: AssemblyTitle("LabelMod Print")]
[assembly: AssemblyVersion("1.1.0.0")]

internal static class Launcher {
    // Bootstrap without referencing WebView2 types before the SDK has been unpacked.
    static void Restore(string directory, string resource, string name) {
        string path = Path.Combine(directory, name);
        using (var stream = typeof(Launcher).Assembly.GetManifestResourceStream(resource))
        using (var data = new MemoryStream()) {
            stream.CopyTo(data);
            var expected = data.ToArray();
            if (File.Exists(path) && new FileInfo(path).Length == expected.Length &&
                File.ReadAllBytes(path).SequenceEqual(expected)) return;
            string temp = path + "." + Guid.NewGuid().ToString("N");
            try {
                File.WriteAllBytes(temp, expected);
                if (File.Exists(path)) File.Replace(temp, path, null);
                else File.Move(temp, path);
            } finally { if (File.Exists(temp)) File.Delete(temp); }
        }
    }

    internal static void Install(string folder) {
        string arch = Environment.Is64BitProcess ? "x64" : "x86";
        string sdk = Path.Combine(folder, "SDK", "1.0.4370.26", arch);
        Directory.CreateDirectory(sdk);
        Restore(sdk, "license", "LICENSE.txt");
        Restore(sdk, arch, "WebView2Loader.dll");
        var assemblies = new Dictionary<string, Assembly>();
        foreach (var name in new[] { "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll" }) {
            Restore(sdk, name, name);
            var library = Assembly.LoadFrom(Path.Combine(sdk, name));
            assemblies.Add(library.FullName, library);
        }
        // The extracted SDK is outside the CLR's default probing directory.
        AppDomain.CurrentDomain.AssemblyResolve += delegate(object sender, ResolveEventArgs args) {
            Assembly library;
            return assemblies.TryGetValue(args.Name, out library) ? library : null;
        };
        ConfigureLoader(sdk);
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static void ConfigureLoader(string sdk) {
        CoreWebView2Environment.SetLoaderDllFolderPath(sdk);
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static void Open(string folder) {
        using (var station = new ReceiptStation(folder)) Application.Run(station);
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    static bool HasRuntime() {
        try {
            return !string.IsNullOrEmpty(CoreWebView2Environment.GetAvailableBrowserVersionString(null));
        } catch(WebView2RuntimeNotFoundException) { return false; }
    }

    static int Missing(bool check, string product, string link) {
        if (!check && MessageBox.Show("برای اجرای چاپ صندوق، این پیش‌نیاز مایکروسافت را نصب کنید و برنامه را دوباره باز کنید.\n"+
            product+"\nصفحهٔ رسمی دریافت باز شود؟", "LabelMod Print", MessageBoxButtons.YesNo,
            MessageBoxIcon.Information)==DialogResult.Yes) {
            try { System.Diagnostics.Process.Start(link); }
            catch(Exception) { MessageBox.Show(link,"LabelMod Print"); }
        }
        return 2;
    }

    [STAThread] static int Main(string[] args) {
        bool check=args.Length==1 && args[0]=="--check";
        Application.EnableVisualStyles();
        bool first;
        using (var instance = new Mutex(false, @"Local\LabelMod.ReceiptStation", out first)) {
            if (!first) {
                if(!check) MessageBox.Show("برنامهٔ چاپ صندوق از قبل باز است. از نوار پایین ویندوز آن را باز کنید.", "LabelMod Print");
                return 3;
            }
            try {
                object release=Microsoft.Win32.Registry.GetValue(
                    @"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full","Release",0);
                if (Convert.ToInt32(release)<394802)
                    return Missing(check,".NET Framework 4.6.2+","https://dotnet.microsoft.com/download/dotnet-framework/net48");
                string folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LabelMod", "ReceiptStation");
                Install(folder);
                if(!HasRuntime())
                    return Missing(check,"Microsoft Edge WebView2 Runtime","https://developer.microsoft.com/microsoft-edge/webview2/#download");
                if(!check) Open(folder);
                return 0;
            } catch (Exception ex) {
                if(!check) MessageBox.Show("آماده‌سازی برنامه ممکن نشد. فضای آزاد و دسترسی به پوشهٔ کاربر ویندوز را بررسی کنید.\n" +
                    ex.GetType().Name + "  0x" + ex.HResult.ToString("X8"), "LabelMod Print", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
    }
}
