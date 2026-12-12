using System;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Drawing;
using System.Diagnostics;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Web.Script.Serialization;
class Package { public string group {get;set;} public long size {get;set;} }
class State { public string[] groups {get;set;} }
class VideoSetup:Form {
    [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr window,int attribute,ref int value,int size);
    protected override void OnHandleCreated(EventArgs e){
        base.OnHandleCreated(e);
        if(SystemInformation.HighContrast)return;
        try {
            int mode=dark?1:0,corners=2;
            if(DwmSetWindowAttribute(Handle,20,ref mode,4)!=0)
                DwmSetWindowAttribute(Handle,19,ref mode,4);
            DwmSetWindowAttribute(Handle,33,ref corners,4);
        }catch(DllNotFoundException){}catch(EntryPointNotFoundException){}
    }
    static string Root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),@"HrenOvium\Video");
    static string Dir=AppDomain.CurrentDomain.BaseDirectory;
    static string Core=Dir;
    static bool update,existing;
#if !PREVIEW
    static bool fromBrowser=false,systemLevel=false;
#endif
#if PREVIEW
    static string PreviewRoot=Path.Combine(Path.GetDirectoryName(Root),"Preview");
    string browserExe;
    void PreparePreview(){
        var build=Path.Combine(PreviewRoot,"builds",Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(build);
        using(var src=Assembly.GetExecutingAssembly().GetManifestResourceStream("browser"))
        using(var archive=new ZipArchive(src,ZipArchiveMode.Read))archive.ExtractToDirectory(build);
        browserExe=Directory.GetFiles(build,"chrome.exe",SearchOption.AllDirectories).Single();
    }
    void ActivatePreview(){
        dynamic shell=Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        foreach(var folder in new[]{Environment.SpecialFolder.DesktopDirectory,Environment.SpecialFolder.Programs}){
            string path=Path.Combine(Environment.GetFolderPath(folder),"HrenOvium Preview.lnk");
            dynamic link=shell.CreateShortcut(path);
            link.TargetPath=browserExe;
            link.Arguments="--user-data-dir=\""+Path.Combine(PreviewRoot,"Profile")+"\" --no-default-browser-check --no-first-run";
            link.WorkingDirectory=Path.GetDirectoryName(browserExe);
            link.IconLocation=browserExe+",0";
            link.Description=SetupBuild.Label+" · отдельный профиль";
            link.Save();
        }
        File.WriteAllText(Path.Combine(PreviewRoot,"active.txt"),browserExe,new UTF8Encoding(false));
    }
#endif
    bool prepared;
    static bool setup=Assembly.GetExecutingAssembly().GetManifestResourceNames().Contains("browser");
    static JavaScriptSerializer json=new JavaScriptSerializer();
    static Package[] packages;
    static string[] enabled=new string[0];
    static string[] groups={"media","local","asr","languages","voices","gpu"};
    static string[] names={"Скачивание видео и музыки","Перевод на компьютере","Распознавание речи","Дополнительные языки","Голоса для озвучки","Ускорение на видеокарте NVIDIA"};
    static string[] desc={"Выбор качества, MP3 и объединение дорожек","С английского на русский и обратно","Whisper для видео без субтитров","Немецкий, испанский и французский","Дмитрий, Ирина и английский голос Piper","CUDA 12 для распознавания речи"};
    static bool IsDark(){
        if(SystemInformation.HighContrast)return false;
        try{return Convert.ToInt32(Microsoft.Win32.Registry.GetValue(
            @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
            "AppsUseLightTheme",1))==0;}catch{return false;}
    }
    static bool dark=IsDark();
    static Color ink=dark?Color.FromArgb(245,245,247):Color.FromArgb(29,29,31);
    static Color muted=dark?Color.FromArgb(190,192,200):Color.FromArgb(86,89,97);
    static Color accent=dark?Color.FromArgb(40,118,219):Color.FromArgb(9,99,205);
    static Color linkText=dark?Color.FromArgb(136,189,255):accent;
    static Color surface=dark?Color.FromArgb(43,43,46):Color.White;
    static Color paper=dark?Color.FromArgb(29,29,31):Color.FromArgb(245,245,247);
    static Color rule=dark?Color.FromArgb(64,64,69):Color.FromArgb(228,228,232);
    Dictionary<string,CheckBox> boxes=new Dictionary<string,CheckBox>();
    Label status;
    Button apply,back;
    ProgressBar bar;
    bool busy=false,done=false;

    // Keep the entire row a native checkbox for tab, space and screen readers.
    static void Round(Graphics g,Rectangle bounds,int r,Color fill,Color border){
        int d=r*2,x=bounds.Left,y=bounds.Top,right=bounds.Right-1,bottom=bounds.Bottom-1;
        using(var path=new System.Drawing.Drawing2D.GraphicsPath()){
            path.AddArc(x,y,d,d,180,90);path.AddArc(right-d,y,d,d,270,90);
            path.AddArc(right-d,bottom-d,d,d,0,90);path.AddArc(x,bottom-d,d,d,90,90);
            path.CloseFigure();
            using(var brush=new SolidBrush(fill))g.FillPath(brush,path);
            if(!border.IsEmpty)using(var pen=new Pen(border))g.DrawPath(pen,path);
        }
    }
    const TextFormatFlags middle=TextFormatFlags.VerticalCenter|TextFormatFlags.SingleLine|TextFormatFlags.NoPadding|TextFormatFlags.NoPrefix;
    // Custom paths with the same stroke, cap and optical footprint as the
    // desktop toolbar. Render at device scale instead of using a font glyph.
    static void DrawComponent(Graphics g,Rectangle bounds,int kind,Color color){
        var saved=g.Save();
        try{
            g.TranslateTransform(bounds.Left,bounds.Top);
            g.ScaleTransform(bounds.Width/24f,bounds.Height/24f);
            using(var pen=new Pen(color,1.65f)){
                pen.StartCap=pen.EndCap=System.Drawing.Drawing2D.LineCap.Round;
                pen.LineJoin=System.Drawing.Drawing2D.LineJoin.Round;
                switch(kind){
                case 0:
                    g.DrawLine(pen,12,3,12,15);
                    g.DrawLines(pen,new[]{new Point(7,10),new Point(12,15),new Point(17,10)});
                    g.DrawLine(pen,3,15,3,18);g.DrawArc(pen,3,16,4,4,90,90);
                    g.DrawLine(pen,5,20,19,20);g.DrawArc(pen,17,16,4,4,0,90);g.DrawLine(pen,21,15,21,18);
                    break;
                case 1:
                    g.DrawEllipse(pen,3,3,18,18);g.DrawEllipse(pen,8,3,8,18);g.DrawLine(pen,3,12,21,12);
                    break;
                case 2:
                    g.DrawArc(pen,9,2,6,6,180,180);g.DrawArc(pen,9,8,6,6,0,180);
                    g.DrawLine(pen,9,5,9,11);g.DrawLine(pen,15,5,15,11);
                    g.DrawArc(pen,5,4,14,14,0,180);g.DrawLine(pen,12,18,12,22);g.DrawLine(pen,9,22,15,22);
                    break;
                case 3:
                    g.DrawLine(pen,2,6,14,6);g.DrawLine(pen,8,3,8,6);
                    g.DrawBezier(pen,12,6,11,11,8,14,3,17);
                    g.DrawBezier(pen,5,9,6,11,8,13,10,14);
                    g.DrawLines(pen,new[]{new Point(11,21),new Point(16,9),new Point(21,21)});
                    g.DrawLine(pen,13,17,19,17);
                    break;
                case 4:
                    for(int i=0;i<5;i++){
                        int height=new[]{3,7,10,6,3}[i];
                        g.DrawLine(pen,4+i*4,12-height,4+i*4,12+height);
                    }
                    break;
                case 5:
                    Round(g,new Rectangle(5,5,15,15),3,Color.Transparent,color);
                    g.DrawRectangle(pen,9,9,6,6);
                    for(int i=9;i<=15;i+=6){
                        g.DrawLine(pen,2,i,5,i);g.DrawLine(pen,19,i,22,i);
                        g.DrawLine(pen,i,2,i,5);g.DrawLine(pen,i,19,i,22);
                    }
                    break;
                }
            }
        }finally{g.Restore(saved);}
    }
    class Choice:CheckBox {
        public int index;
        public string amount;
        bool hover;
        protected override void OnMouseEnter(EventArgs e){base.OnMouseEnter(e);hover=true;Invalidate();}
        protected override void OnMouseLeave(EventArgs e){base.OnMouseLeave(e);hover=false;Invalidate();}
        protected override void OnPaint(PaintEventArgs e){
            var g=e.Graphics;
            g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            int u=Height/2,side=Height*4/9,mark=Height/3;
            bool hc=SystemInformation.HighContrast;
            var fg=hc?SystemColors.WindowText:ink;
            var hint=hc?fg:muted;
            var blue=hc?SystemColors.Highlight:accent;
            var bg=hc?SystemColors.Window:surface;
            if(Enabled&&hover&&!hc)bg=dark?Color.FromArgb(52,52,57):Color.FromArgb(239,243,250);
            if(!Enabled)fg=hint=blue=hc?SystemColors.GrayText:muted;
            if(index==0||index==groups.Length-1){
                // A buffered WinForms paint can hand us an opaque black
                // surface, especially on scaled Windows 10 desktops.
                g.Clear(Parent==null?paper:Parent.BackColor);
                Round(g,ClientRectangle,u/2,bg,Color.Empty);
                using(var brush=new SolidBrush(bg))g.FillRectangle(brush,0,index==0?u:0,Width,Height-u);
            }else g.Clear(bg);
            int start=Height+u/12,end=Width-Height*5/2;
            if(index>0&&!hc)using(var pen=new Pen(rule))g.DrawLine(pen,start,0,Width-u/2,0);
            DrawComponent(g,new Rectangle(u-side/2,u-side/2,side,side),index,hc?fg:Checked&&Enabled?linkText:hint);
            TextRenderer.DrawText(g,Text,Font,new Rectangle(start,Height/12,end-start,u),fg,middle);
            using(var small=new Font("Segoe UI",9.75f)){
                TextRenderer.DrawText(g,desc[index],small,new Rectangle(start,u-Height/12,end-start,u),hint,middle);
                TextRenderer.DrawText(g,amount,small,new Rectangle(end,0,Height*3/2,Height),hint,middle|TextFormatFlags.Right);
            }
            int x=Width-u/2-mark,y=u-mark/2;
            Round(g,new Rectangle(x,y,mark,mark),mark/4,Checked?blue:bg,Checked?blue:hc?fg:Color.FromArgb(124,133,148));
            if(Checked)using(var pen=new Pen(hc?SystemColors.HighlightText:Color.White,mark/8f)){
                pen.LineJoin=System.Drawing.Drawing2D.LineJoin.Round;
                g.DrawLines(pen,new[]{new Point(x+mark/5,y+mark/2),new Point(x+mark*2/5,y+mark*7/10),new Point(x+mark*4/5,y+mark/4)});
            }
            if(Focused&&ShowFocusCues)Round(g,Rectangle.Inflate(ClientRectangle,-2,-2),u/3,Color.Transparent,hc?fg:blue);
        }
    }
    class SetupButton:Button {
        public bool primary;
        bool hover,pressed;
        protected override void OnMouseEnter(EventArgs e){base.OnMouseEnter(e);hover=true;Invalidate();}
        protected override void OnMouseLeave(EventArgs e){base.OnMouseLeave(e);hover=false;Invalidate();}
        protected override void OnMouseDown(MouseEventArgs e){base.OnMouseDown(e);pressed=true;Invalidate();}
        protected override void OnMouseUp(MouseEventArgs e){base.OnMouseUp(e);pressed=false;Invalidate();}
        protected override void OnPaint(PaintEventArgs e){
            if(SystemInformation.HighContrast){base.OnPaint(e);return;}
            var g=e.Graphics;
            g.Clear(Parent==null?paper:Parent.BackColor);
            g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            var fill=primary?accent:surface;
            if(hover)fill=primary?Color.FromArgb(12,82,175):dark?Color.FromArgb(57,57,62):Color.FromArgb(232,237,245);
            if(pressed)fill=primary?Color.FromArgb(9,65,155):dark?Color.FromArgb(70,70,76):Color.FromArgb(218,225,235);
            if(!Enabled)fill=rule;
            Round(g,ClientRectangle,Height/4,fill,primary?Color.Empty:rule);
            var fg=Enabled?(primary?Color.White:ink):muted;
            TextRenderer.DrawText(g,Text,Font,ClientRectangle,fg,middle|TextFormatFlags.HorizontalCenter);
            if(Focused&&ShowFocusCues)Round(g,Rectangle.Inflate(ClientRectangle,-3,-3),Height/5,Color.Transparent,fg);
        }
    }
    Label Line(string text,int x,int y,int width,int h,float pt,Color c,bool bold=false){
        var lab=new Label{Text=text,Left=x,Top=y,Width=width,Height=h,ForeColor=SystemInformation.HighContrast?SystemColors.WindowText:c,TextAlign=ContentAlignment.MiddleLeft,
          Font=new Font("Segoe UI",pt,bold?FontStyle.Bold:FontStyle.Regular),BackColor=Color.Transparent};
        Controls.Add(lab);return lab;
    }
    Button ActionButton(string text,int x,int w,bool primary){
        var b=new SetupButton{Text=text,Left=x,Top=ClientSize.Height-54,Width=w,Height=36,primary=primary,
            Font=new Font("Segoe UI Semibold",10),Cursor=Cursors.Hand};
        Controls.Add(b);return b;
    }
    static string SizeOf(long length){return Math.Ceiling(length/1048576.0)+" МБ";}
#if BUNDLE
    string Title(){return SetupBuild.Label;}
#else
    string Title(){return "HrenOvium";}
#endif
#if PREVIEW
    string Subtitle(){return "У Preview свой профиль и ярлык. Основной браузер не изменится.";}
#else
    string Subtitle(){return "Выберите инструменты. Остальные можно добавить позже.";}
#endif
    VideoSetup(){
        Text=setup?Title():"HrenOvium  ·  Видео"; StartPosition=FormStartPosition.CenterScreen;
        AutoScaleDimensions=new SizeF(96,96);AutoScaleMode=AutoScaleMode.Dpi;
        ClientSize=new Size(552,update?210:534); Font=new Font("Segoe UI",10);
        FormBorderStyle=FormBorderStyle.FixedDialog;MaximizeBox=false;
        BackColor=SystemInformation.HighContrast?SystemColors.Window:paper;
        Icon=Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        Line(setup?"Что добавить к браузеру?":update?"Обновление загрузчика":"Видео и перевод",19,9,512,34,15,ink,true);
        Line(setup?Subtitle():update?"При обновлении набор компонентов сохранится.":"Можно изменить выбор в любое время.",20,43,512,24,10,muted);
        for(int i=0;i<groups.Length;i++){
            string group=groups[i];
            string amount=SizeOf(packages.Where(p=>p.group==group).Sum(p=>p.size));
            var cb=new Choice{Left=20,Top=80+i*54,Width=512,Height=54,Text=names[i],index=i,amount=amount,
                AccessibleDescription=desc[i]+". "+amount,TabIndex=i,Visible=!update,
                Font=new Font("Segoe UI Semibold",10.5f),Checked=existing ? enabled.Contains(group) : group=="media",Cursor=Cursors.Hand};
            boxes.Add(group,cb);Controls.Add(cb);
            cb.CheckedChanged+=delegate{RefreshState(group);};
        }
        status=Line("",20,ClientSize.Height-126,512,57,9.75f,muted);
        bar=new ProgressBar{Left=20,Top=ClientSize.Height-67,Width=512,Height=4,Visible=false,Style=ProgressBarStyle.Marquee};
        Controls.Add(bar);
        back=ActionButton("Отмена",update?226:274,112,false);
        apply=ActionButton(update?"Обновить загрузчик":setup?"Установить":"Применить",update?348:396,update?184:136,true);
        back.TabIndex=groups.Length;apply.TabIndex=groups.Length+1;
        back.Click+=delegate{Close();};
        apply.Click+=async delegate{await Go();};
        FormClosing+=delegate(object sender,FormClosingEventArgs e){if(busy)e.Cancel=true;};
        AcceptButton=apply;CancelButton=back;
        RefreshState("");
        if(update)foreach(var b in boxes.Values)b.Enabled=false;
    }
    void RefreshState(string group){
        if(group=="languages" && boxes[group].Checked)boxes["local"].Checked=true;
        if(group=="local" && !boxes[group].Checked)boxes["languages"].Checked=false;
        if(group=="gpu" && boxes[group].Checked)boxes["asr"].Checked=true;
        if(group=="asr" && !boxes[group].Checked)boxes["gpu"].Checked=false;
        long total=packages.Where(p=>boxes[p.group].Checked && !enabled.Contains(p.group)).Sum(p=>p.size);
        status.Text=update?"Проверить и установить последнюю версию yt-dlp с GitHub?":
            (total==0?"Скачивать ничего не нужно.":"Скачаем до "+SizeOf(total)+".")+" Выбор сохранится при обновлении.\n"+
            (enabled.Any(g=>boxes.ContainsKey(g)&&!boxes[g].Checked)?"После проверки новых файлов удалим компоненты без галочки.":
            "Облачная обработка отключена. Модели загружаются из внешних источников.");
    }
    void ShowState(string text){
        if(InvokeRequired){BeginInvoke(new Action<string>(ShowState),text);return;}status.Text=text;
    }
    static void Extract(string resource,string file){
        using(var s=Assembly.GetExecutingAssembly().GetManifestResourceStream(resource))
        using(var output=File.Create(file))s.CopyTo(output);
    }
    void Install(string choice){
        Directory.CreateDirectory(Root);
        if(setup && !prepared){
            ShowState("Подготовка браузера…");
#if PREVIEW
            PreparePreview();
#else
            string tmp=Path.Combine(Root,"setup-"+Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tmp);
            try{
                string exe=Path.Combine(tmp,"HrenOvium-setup-x64.exe");
                Extract("browser",exe);
                ShowState("Установка HrenOvium…");
                // Only forward the two browser update switches. A normal install
                // already has the component chooser as its confirmation dialog.
                string flags=fromBrowser?"--personal-updater":"--do-not-launch-chrome";
                if(systemLevel)flags+=" --system-level";
                using(var p=Process.Start(new ProcessStartInfo(exe,flags){UseShellExecute=false,WorkingDirectory=tmp})){
                    p.WaitForExit();
                    if(p.ExitCode!=0)throw new Exception("Установка браузера отменена или завершилась с ошибкой "+p.ExitCode+".");
                }
            }finally{try{Directory.Delete(tmp,true);}catch{}}
            // A machine-wide update must not run a per-user package manager.
            if(systemLevel)return;
#endif
            ShowState("Подготовка инструментов видео…");
            Core=Path.Combine(Root,"core-"+Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(Core);
            using(var src=Assembly.GetExecutingAssembly().GetManifestResourceStream("core"))
            using(var archive=new ZipArchive(src,ZipArchiveMode.Read))archive.ExtractToDirectory(Core);
            prepared=true;
        }
        var start=new ProcessStartInfo(Path.Combine(Core,@"runtime\python.exe"),
            "-B components.py \""+choice+"\" \""+Path.Combine(Dir,"components")+"\""){
            WorkingDirectory=Core,UseShellExecute=false,CreateNoWindow=true,RedirectStandardOutput=true,
            StandardOutputEncoding=Encoding.UTF8
        };
        using(var p=Process.Start(start)){
            string last=null;
            while(!p.StandardOutput.EndOfStream){last=p.StandardOutput.ReadLine();ShowState(last);}
            p.WaitForExit();
            if(p.ExitCode!=0)throw new Exception(last??"Не удалось запустить обработчик компонентов.");
        }
#if PREVIEW
        ActivatePreview();
#endif
    }
    async Task Go(){
        if(done){Close();return;}
        string choice=update?"update":String.Join(",",groups.Where(g=>boxes[g].Checked));
        busy=true;bar.Visible=true;apply.Enabled=back.Enabled=false;
        foreach(var b in boxes.Values)b.Enabled=false;
        try{
            await Task.Run(()=>Install(choice));
            done=true;
#if PREVIEW
            status.Text=Title()+" установлена. Запустите её через ярлык HrenOvium Preview.";
#else
            status.Text=update?"Загрузчик обновлён.":setup?Title()+" установлен. Откройте HrenOvium через меню «Пуск».":"Изменения сохранены.";
#endif
            apply.Text="Готово";back.Visible=false;
        }catch(Exception e){
            status.Text=e.Message;
            if(!update)foreach(var b in boxes.Values)b.Enabled=true;
            apply.Text="Повторить";
        }finally{busy=false;bar.Visible=false;apply.Enabled=back.Enabled=true;apply.Focus();}
    }
    [STAThread] static void Main(string[] args){
        using(var mutex=new Mutex(false,@"Local\HrenOvium.VideoSetup")){
            try{if(!mutex.WaitOne(0)){Environment.ExitCode=1618;return;}}catch(AbandonedMutexException){}
            Application.EnableVisualStyles();
            try{
                update=!setup && args.Contains("--update");
                using(var file=new StreamReader(Assembly.GetExecutingAssembly().GetManifestResourceStream("catalog")))
                    packages=json.Deserialize<Package[]>(file.ReadToEnd());
                string state=Path.Combine(Root,"selected.json");
                existing=File.Exists(state);
                enabled=existing?json.Deserialize<State>(File.ReadAllText(state)).groups:new string[0];
#if BUNDLE && !PREVIEW
                if(args.Contains("--personal-updater")){
                    if(args.Any(a=>a!="--personal-updater" && a!="--system-level"))
                        throw new Exception("Неизвестный параметр обновления.");
                    fromBrowser=true;
                    systemLevel=args.Contains("--system-level");
                    if(enabled==null || enabled.Except(groups).Any())
                        throw new Exception("Не удалось прочитать выбранные компоненты.");
                    using(var form=new VideoSetup()){
                        form.Install(String.Join(",",enabled));
                    }
                    return;
                }
#endif
#if PREVIEW
                if(args.Length==1 && args[0].StartsWith("--components=")){
                    var choice=args[0].Substring("--components=".Length);
                    if(choice.Length!=0 && choice.Split(',').Except(groups).Any())throw new Exception("Неизвестный компонент");
                    using(var form=new VideoSetup()){form.Install(choice);}
                    return;
                }
#endif
                Application.Run(new VideoSetup());
            }catch(Exception e){
                Environment.ExitCode=1;
                if(args.Any(a=>a.StartsWith("--components=")))Console.Error.WriteLine(e.Message);
                else MessageBox.Show(e.Message,"HrenOvium");
            }
        }
    }
}
