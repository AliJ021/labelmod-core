#if STATION_TEST
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Runtime.CompilerServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

internal static class StationTests {
    [STAThread] static int Main() {
        string root=Path.Combine(Path.GetTempPath(),"LabelModTest-"+Guid.NewGuid().ToString("N"));
        Console.WriteLine("Profile "+root);
        string arch=Environment.Is64BitProcess?"x64":"x86";
        string sdk=Path.Combine(root,"SDK","1.0.4370.26",arch);
        Directory.CreateDirectory(sdk);
        File.WriteAllText(Path.Combine(sdk,"WebView2Loader.dll"),"broken");
        Launcher.Install(root);
        Console.WriteLine(arch+" restored");
        Application.EnableVisualStyles();
        return Run(root);
    }
    [MethodImpl(MethodImplOptions.NoInlining)]
    static int Run(string root) { return ReceiptStation.Test(root); }
}

internal sealed partial class ReceiptStation {
    sealed class FakeQueue : HttpMessageHandler {
        internal readonly List<string> actions=new List<string>();
        internal bool idle, grant=true, disconnect, loseAck;
        internal readonly Guid invoice=Guid.NewGuid();
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req,CancellationToken cancel) {
            if(req.RequestUri.Host!="station.invalid" || !req.Headers.Contains("x-csrf-token"))
                throw new InvalidOperationException();
            if(disconnect) throw new HttpRequestException();
            string response="{}";
            if(req.RequestUri.AbsolutePath.EndsWith("/next")) {
                if(!idle) response="{\"job\":{\"id\":\""+Guid.NewGuid()+"\",\"invoiceId\":\""+invoice+"\"}}";
            } else {
                string body=await req.Content.ReadAsStringAsync();
                string action=new System.Web.Script.Serialization.JavaScriptSerializer().Deserialize<Dictionary<string,string>>(body)["action"];
                actions.Add(action);
                if(action=="start") response=grant?"{\"granted\":true}":"{\"state\":\"cancelled\"}";
                if(action=="done" && loseAck) {loseAck=false;throw new HttpRequestException();}
            }
            return new HttpResponseMessage(HttpStatusCode.OK) {Content=new StringContent(response)};
        }
    }

    static void Check(bool success,string name) {
        if(!success) throw new InvalidOperationException(name);
        Console.WriteLine("PASS "+name);
    }
    internal static int Test(string root) {
        int result=1;
        var queue=new FakeQueue();
        using(var form=new ReceiptStation(root,queue)) {
            form.Shown-=form.Start;
            form.ShowInTaskbar=false;
            form.StartPosition=FormStartPosition.Manual;
            form.Location=new Point(-16000,-16000);
            form.Shown+=async delegate {
                try {await form.Exercise(queue);result=0;}
                catch(Exception e) {Console.Error.WriteLine(e);}
                finally {form.Close();}
            };
            Application.Run(form);
        }
        return result;
    }

    async Task Exercise(FakeQueue queue) {
        var env=await CoreWebView2Environment.CreateAsync(null,Path.Combine(folder,"Profile"));
        await Init(receipt,env);
        var web=receipt.CoreWebView2;
        var cm=web.CookieManager;
        cm.AddOrUpdateCookie(cm.CreateCookie("labelmod_csrf","local","station.invalid","/"));
        bool reject=false;
        web.AddWebResourceRequestedFilter("*",CoreWebView2WebResourceContext.All);
        web.WebResourceRequested+=(o,e)=>{
            bool valid=!reject && e.Request.Uri==Origin+"/api/invoices/"+queue.invoice+"/print";
            string html="<html dir='rtl'><div class='sheet'><p class='totals'>رسید آزمایشی ۱۲۳</p></div><button id='print-btn'>چاپ</button></html>";
            e.Response=env.CreateWebResourceResponse(new MemoryStream(Encoding.UTF8.GetBytes(html)),
                valid?200:404,valid?"OK":"Not Found","Content-Type: text/html; charset=utf-8");
        };
        branch=Guid.NewGuid().ToString();printer="MOCK";
        running=true;Park();
        int submitted=0;
        var latency=Stopwatch.StartNew();
        PrintReceipt submit=async settings=>{
            Console.WriteLine("Receipt ready for spool: {0} ms",latency.ElapsedMilliseconds);
            submitted++;
            if(settings.PrinterName!=printer) throw new InvalidOperationException();
            string file=Path.Combine(folder,"sample.pdf");
            Check(await web.PrintToPdfAsync(file) && new FileInfo(file).Length>1000,"offline receipt PDF");
            return CoreWebView2PrintStatus.Succeeded;
        };
        queue.loseAck=true;
        await Tick(p=>true,submit);
        Check(submitted==1 && string.Join(",",queue.actions)=="ready,start,done,done","lost acknowledgement, single submit: "+string.Join(",",queue.actions));
        queue.actions.Clear();
        latency.Restart();
        queue.grant=false;
        await Tick(p=>true,submit);
        Console.WriteLine("Next job: {0} ms",latency.ElapsedMilliseconds);
        Check(submitted==1 && string.Join(",",queue.actions)=="ready,start","phone cancelled");
        queue.actions.Clear();
        queue.grant=true;
        await Tick(p=>false,submit);
        Check(submitted==1 && string.Join(",",queue.actions)=="unavailable","offline printer");
        queue.actions.Clear();reject=true;
        await Tick(p=>true,submit);
        Check(submitted==1 && string.Join(",",queue.actions)=="unavailable","HTTP error before spool");
        queue.actions.Clear();reject=false;
        await Tick(p=>true,s=>{submitted++;throw new InvalidOperationException();});
        Check(submitted==2 && string.Join(",",queue.actions)=="ready,start,unknown","uncertain spool never retried");
        queue.actions.Clear();
        await Tick(p=>true,s=>{submitted++;return Task.FromResult(CoreWebView2PrintStatus.PrinterUnavailable);});
        Check(submitted==3 && string.Join(",",queue.actions)=="ready,start,unavailable","printer refused the job");
        queue.idle=true;queue.disconnect=true;
        for(int i=0;i<4;i++) await Tick(p=>true,submit);
        Check(timer.Interval==12000,"network backoff");
        queue.disconnect=false;
        await Tick(p=>true,submit);
        await Task.Delay(2500);
        Check(web.Source=="about:blank" && !receipt.Visible && timer.Interval==1500,"idle after recovery");
        var ids=env.GetProcessInfos().Select(p=>p.ProcessId).Concat(new[]{Process.GetCurrentProcess().Id}).Distinct();
        var ps=ids.Select(Process.GetProcessById).ToArray();
        var cpu=ps.Sum(p=>p.TotalProcessorTime.TotalMilliseconds);
        var watch=Stopwatch.StartNew();
        for(int i=0;i<4;i++) {await Task.Delay(1500);await Tick(p=>true,submit);}
        foreach(var p in ps) p.Refresh();
        Console.WriteLine("Idle processes={0}, private={1:F1} MiB, working set sum={2:F1} MiB, CPU={3:F1} ms over {4} ms",
            ps.Length,ps.Sum(p=>p.PrivateMemorySize64)/1048576d,ps.Sum(p=>p.WorkingSet64)/1048576d,
            ps.Sum(p=>p.TotalProcessorTime.TotalMilliseconds)-cpu,watch.ElapsedMilliseconds);
        foreach(var p in ps) p.Dispose();
    }
}
#endif
