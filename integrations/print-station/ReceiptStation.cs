using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Printing;
using System.IO;
using System.Linq;
using System.Management;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal sealed class ReceiptStation : Form {
    const string Origin = "https://hesab.labelmod.com";
    readonly string folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "LabelMod", "ReceiptStation");
    readonly WebView2 login = new WebView2(), receipt = new WebView2();
    readonly ComboBox branches = new ComboBox(), printers = new ComboBox();
    readonly Button refresh = new Button(), toggle = new Button();
    readonly Label status = new Label();
    readonly Timer timer = new Timer { Interval = 1500 };
    readonly JavaScriptSerializer json = new JavaScriptSerializer();
    readonly HttpClient http = new HttpClient(new HttpClientHandler { UseCookies=false, AllowAutoRedirect=false }) {
        Timeout = TimeSpan.FromSeconds(5)
    };
    bool running, busy, rememberRunning;
    string branch, printer;

    [STAThread] static void Main() {
        ServicePointManager.SecurityProtocol=SecurityProtocolType.Tls12;
        Application.EnableVisualStyles();
        Application.Run(new ReceiptStation());
    }
    ReceiptStation() {
        Text="لیبل مد | چاپگر صندوق"; Size=new Size(1040,720);
        var bar=new FlowLayoutPanel {Dock=DockStyle.Top, Height=78, RightToLeft=RightToLeft.Yes, AutoScroll=true};
        refresh.Text="۱. خواندن شعبه‌ها"; toggle.Text="۲. فعال‌کردن چاپ";
        refresh.AutoSize=toggle.AutoSize=status.AutoSize=true;
        printers.DropDownStyle=branches.DropDownStyle=ComboBoxStyle.DropDownList;
        printers.Width=210; branches.Width=150;
        bar.Controls.AddRange(new Control[]{refresh, branches, printers, toggle, status});
        login.Dock=receipt.Dock=DockStyle.Fill;
        Controls.Add(login); Controls.Add(receipt); Controls.Add(bar);
        login.BringToFront(); bar.BringToFront();
        toggle.Enabled=refresh.Enabled=false;
        refresh.Click += async delegate { await LoadChoices(); };
        toggle.Click += delegate {
            if(running) {
                try { File.WriteAllLines(Path.Combine(folder,"selection.txt"),new[]{branch,printer,"paused"}); }
                catch(IOException) {status.Text="توقف برای اجرای بعدی ذخیره نشد.";}
                SetRunning(false); return;
            }
            var choice=branches.SelectedItem as Branch;
            if(choice==null || printers.SelectedItem==null) return;
            branch=choice.id; printer=printers.SelectedItem.ToString();
            try { File.WriteAllLines(Path.Combine(folder,"selection.txt"),new[]{branch,printer,"active"}); }
            catch(IOException) { status.Text="ذخیره انتخاب ممکن نشد."; return; }
            SetRunning(true);
        };
        timer.Tick += async delegate { if(!busy && running) await Tick(); };
        Shown += async delegate {
            try {
                Directory.CreateDirectory(folder);
                var env=await CoreWebView2Environment.CreateAsync(null,Path.Combine(folder,"Profile"));
                await Init(login,env); await Init(receipt,env);
                login.Source=new Uri(Origin);
                refresh.Enabled=true; status.Text="وارد حساب مسئول شعبه شوید و «خواندن شعبه‌ها» را بزنید.";
                if(File.Exists(Path.Combine(folder,"selection.txt"))) {
                    await LoadChoices();
                    if(rememberRunning && branches.SelectedItem!=null && printers.SelectedItem!=null) {
                        branch=((Branch)branches.SelectedItem).id; printer=printers.SelectedItem.ToString();
                        SetRunning(true);
                    }
                }
            } catch(Exception) { status.Text="راه‌اندازی Microsoft Edge WebView2 ممکن نشد."; }
        };
    }
    async Task Init(WebView2 view,CoreWebView2Environment env) {
        await view.EnsureCoreWebView2Async(env);
        view.CoreWebView2.Settings.AreHostObjectsAllowed=false;
        view.CoreWebView2.Settings.IsWebMessageEnabled=false;
        view.CoreWebView2.NewWindowRequested+=(o,e)=>e.Handled=true;
        view.CoreWebView2.NavigationStarting+=(o,e)=>{
            Uri u;
            if(!Uri.TryCreate(e.Uri,UriKind.Absolute,out u) || u.GetLeftPart(UriPartial.Authority)!=Origin) e.Cancel=true;
        };
    }
    sealed class Branch {
        public string id {get;set;} public string name {get;set;}
        public override string ToString(){return name;}
    }
    sealed class Reply {
        public string state {get;set;} public bool granted {get;set;}
        public Job job {get;set;} public Branch[] branches {get;set;}
    }
    sealed class Job { public Guid id {get;set;} public Guid invoiceId {get;set;} }
    async Task<Reply> Api(string path,object body) {
        var cookies=await login.CoreWebView2.CookieManager.GetCookiesAsync(Origin+"/api/"+path);
        using(var req=new HttpRequestMessage(body==null ? HttpMethod.Get : HttpMethod.Post,Origin+"/api/"+path)) {
            req.Headers.Add("Origin",Origin);
            req.Headers.Add("Cookie",string.Join("; ",cookies.Where(c=>c.Name.StartsWith("labelmod_")).Select(c=>c.Name+"="+c.Value)));
            if(body!=null) {
                var csrf=cookies.FirstOrDefault(c=>c.Name=="labelmod_csrf");
                if(csrf==null) throw new UnauthorizedAccessException();
                req.Headers.Add("x-csrf-token",Uri.UnescapeDataString(csrf.Value));
                req.Content=new StringContent(json.Serialize(body),Encoding.UTF8,"application/json");
            }
            using(var res=await http.SendAsync(req)) {
                if((int)res.StatusCode==401 || (int)res.StatusCode==403) throw new UnauthorizedAccessException();
                res.EnsureSuccessStatusCode();
                return json.Deserialize<Reply>(await res.Content.ReadAsStringAsync());
            }
        }
    }
    async Task LoadChoices() {
        refresh.Enabled=false;
        try {
            var res=await Api("branches",null);
            branches.Items.Clear(); printers.Items.Clear();
            foreach(var b in res.branches) branches.Items.Add(b);
            foreach(string p in PrinterSettings.InstalledPrinters) printers.Items.Add(p);
            if(branches.Items.Count==1) branches.SelectedIndex=0;
            string file=Path.Combine(folder,"selection.txt");
            if(File.Exists(file)) {
                var saved=File.ReadAllLines(file);
                if(saved.Length>=2) {
                    branches.SelectedItem=branches.Items.Cast<Branch>().FirstOrDefault(b=>b.id==saved[0]);
                    rememberRunning=saved.Length==3 && saved[2]=="active";
                    printers.SelectedItem=saved[1];
                }
            }
            toggle.Enabled=true; status.Text="شعبه و فیش‌پرینتر ویندوز را انتخاب کنید.";
        } catch(Exception) { status.Text="ورود به حساب و اتصال به حسابداری را بررسی کنید."; }
        finally { refresh.Enabled=!running; }
    }
    void SetRunning(bool on) {
        running=on; branches.Enabled=printers.Enabled=refresh.Enabled=!on;
        toggle.Text=on?"توقف دریافت":"فعال‌کردن چاپ";
        status.Text=on?"آمادهٔ دریافت رسید":"دریافت متوقف است";
        if(on) timer.Start(); else timer.Stop();
    }
    // An explicit offline/error flag is useful before handing paper to the spooler.
    // Some LAN drivers do not report one. PrintAsync remains authoritative for submission.
    static bool Available(string name) {
        if(!(new PrinterSettings { PrinterName=name }).IsValid) return false;
        try {
            using(var search=new ManagementObjectSearcher("SELECT Name,WorkOffline,PrinterStatus FROM Win32_Printer"))
            using(var found=search.Get()) foreach(ManagementObject p in found) using(p) {
                if(!string.Equals(Convert.ToString(p["Name"]),name,StringComparison.OrdinalIgnoreCase)) continue;
                int state=Convert.ToInt32(p["PrinterStatus"]);
                return !Convert.ToBoolean(p["WorkOffline"]) && state!=6 && state!=7;
            }
        } catch(ManagementException) { }
        return true;
    }
    async Task Prepare(Guid invoiceId) {
        var target=new Uri(Origin+"/api/invoices/"+invoiceId+"/print");
        var complete=new TaskCompletionSource<bool>();
        EventHandler<CoreWebView2NavigationCompletedEventArgs> handler=(o,e)=>complete.TrySetResult(e.IsSuccess);
        receipt.CoreWebView2.NavigationCompleted+=handler;
        try {
            receipt.CoreWebView2.Navigate(target.AbsoluteUri);
            if(await Task.WhenAny(complete.Task,Task.Delay(5000))!=complete.Task || !await complete.Task)
                throw new InvalidOperationException();
            var watch=Stopwatch.StartNew();
            while(watch.ElapsedMilliseconds<3000) {
                if(receipt.Source!=target) throw new InvalidOperationException();
                var ready=await receipt.CoreWebView2.ExecuteScriptAsync(
                    "document.readyState==='complete' && document.fonts.status==='loaded' && !!document.querySelector('.sheet .totals') && !!document.getElementById('print-btn') && [...document.images].every(i=>i.complete)");
                if(ready=="true") return;
                await Task.Delay(100);
            }
            throw new TimeoutException();
        } finally { receipt.CoreWebView2.NavigationCompleted-=handler; }
    }
    async Task Tick() {
        busy=true; toggle.Enabled=false;
        try {await ProcessNext();}
        finally {busy=false;toggle.Enabled=true;}
    }
    async Task ProcessNext() {
        string path=null; bool enteredSpooler=false;
        try {
            string root="receipt-station/"+Guid.Parse(branch);
            var next=await Api(root+"/next",new{});
            if(next.job==null) return;
            path=root+"/jobs/"+next.job.id;
            var device=printer;
            if(!await Task.Run(()=>Available(device))) throw new InvalidOperationException();
            await Prepare(next.job.invoiceId);
            var settings=receipt.CoreWebView2.Environment.CreatePrintSettings();
            settings.PrinterName=device;
            settings.MarginTop=settings.MarginBottom=settings.MarginLeft=settings.MarginRight=0;
            settings.ShouldPrintHeaderAndFooter=false;
            settings.ShouldPrintBackgrounds=true;
            settings.MediaSize=CoreWebView2PrintMediaSize.Default;
            await Api(path,new{action="ready"});
            var watch=Stopwatch.StartNew();
            while(watch.ElapsedMilliseconds<12000) {
                var claim=await Api(path,new{action="start"});
                if(claim.granted) {
                    enteredSpooler=true;
                    var result=await receipt.CoreWebView2.PrintAsync(settings);
                    string action=result==CoreWebView2PrintStatus.Succeeded ? "done" :
                        result==CoreWebView2PrintStatus.PrinterUnavailable ? "unavailable" : "unknown";
                    // Never call PrintAsync again to recover a lost acknowledgement.
                    for(int i=0;;i++) {
                        try { await Api(path,new{action}); break; }
                        catch(HttpRequestException) {if(i>=2) throw;}
                        await Task.Delay(400);
                    }
                    status.Text=action=="done"?"رسید به چاپگر فرستاده شد":action=="unavailable"?"چاپگر در دسترس نیست":"صف چاپ ویندوز را بررسی کنید";
                    return;
                }
                if(claim.state!="ready") return;
                await Task.Delay(250);
            }
            await Api(path,new{action="unavailable"});
        } catch(UnauthorizedAccessException) {
            SetRunning(false);status.Text="با حساب دارای دسترسی گزارش شعبه دوباره وارد شوید.";
        } catch(Exception) {
            status.Text=enteredSpooler?"نتیجهٔ ارسال نامعلوم است؛ صف چاپ را بررسی کنید.":"ارتباط یا چاپگر آماده نیست.";
        }
        if(path!=null) try {await Api(path,new{action=enteredSpooler?"unknown":"unavailable"});} catch(Exception) { }

    }
}
