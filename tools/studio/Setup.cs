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
class Package { public string group {get;set;} public long size {get;set;} public string hash {get;set;} public string name {get;set;} }
class State { public string[] groups {get;set;} public string[] hashes {get;set;} }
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
            int background=ColorTranslator.ToWin32(paper);
            DwmSetWindowAttribute(Handle,35,ref background,4);
        }catch(DllNotFoundException){}catch(EntryPointNotFoundException){}
    }
    static string Root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),@"HrenOvium\Video");
    static string Dir=AppDomain.CurrentDomain.BaseDirectory;
    static string Core=Dir;
    static bool update,existing,upgrade=false;
    static readonly string InstalledBrowser=Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        @"Chromium\Application\chrome.exe");
    static bool InstalledHere(){
        return File.Exists(InstalledBrowser) &&
            String.Equals(FileVersionInfo.GetVersionInfo(InstalledBrowser).ProductName,
                          "HrenOvium",StringComparison.OrdinalIgnoreCase);
    }
    static bool MayLaunch(){
        // Never start a per-user browser with installer elevation.
        using(var user=System.Security.Principal.WindowsIdentity.GetCurrent())
            return !new System.Security.Principal.WindowsPrincipal(user).IsInRole(
                System.Security.Principal.WindowsBuiltInRole.Administrator);
    }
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
            link.Arguments="--user-data-dir=\""+Path.Combine(PreviewRoot,"Profile")+"\" --hrenovium-preview --no-default-browser-check --no-first-run";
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
    static HashSet<string> installed=new HashSet<string>();
    // Until 1.26 the voices selection also contained three Piper voices.
    // Carry over only the model files the user had actually selected.
    static string[] MigrateVoices(string[] prior,HashSet<string> hashes){
        if(prior==null || !prior.Contains("voices"))return prior;
        var keep=new List<string>(prior);
        foreach(var group in new[]{"irina","dmitri","lessac"}){
            if(!keep.Contains(group) && packages.Any(p=>p.group==group &&
               p.name.EndsWith(".onnx",StringComparison.Ordinal) && hashes.Contains(p.hash)))
                keep.Add(group);
        }
        return keep.ToArray();
    }
    static bool Available(Package p){
        if(!enabled.Contains(p.group) || !installed.Contains(p.hash))return false;
        var name=p.name=="media.zip"?"media-downloader":p.name=="gpu.zip"?"cuda":
            p.name.EndsWith(".zip")?p.name.Substring(0,p.name.Length-4):p.name;
        var path=Path.Combine(Root,name);
        return File.Exists(path) || Directory.Exists(path);
    }
    static string[] groups={"media","local","asr","languages","voices","gpu","irina","dmitri","lessac"};
    static string[] names={"Видео и музыка","Перевод на компьютере","Распознавание речи","Немецкий, испанский и французский","Компактная озвучка · RU","Ускорение NVIDIA","Ирина · RU","Дмитрий · RU","Lessac · EN"};
    static string[] desc={"Скачивание, обрезка и сжатие видео, MP3","Английский и русский в обе стороны","Whisper для видео без субтитров","Включает перевод на компьютере","Женский и мужской голоса вместе","Включает распознавание речи · CUDA 12","Дополнительный женский голос","Дополнительный мужской голос","Дополнительный женский голос"};
    static bool IsDark(){
        if(SystemInformation.HighContrast)return false;
        try{return Convert.ToInt32(Microsoft.Win32.Registry.GetValue(
            @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
            "AppsUseLightTheme",1))==0;}catch{return false;}
    }
    static bool dark=IsDark();
    static bool contrast {get{return SystemInformation.HighContrast;}}
    static Color ink {get{return contrast?SystemColors.WindowText:dark?Color.FromArgb(247,247,249):Color.FromArgb(29,30,34);}}
    static Color muted {get{return contrast?ink:dark?Color.FromArgb(195,199,207):Color.FromArgb(83,89,100);}}
    static Color accent {get{return contrast?SystemColors.Highlight:Color.FromArgb(9,105,213);}}
    static Color linkText {get{return contrast?SystemColors.HotTrack:dark?Color.FromArgb(134,194,255):Color.FromArgb(6,89,184);}}
    static Color paper {get{return contrast?SystemColors.Window:dark?Color.FromArgb(35,36,39):Color.FromArgb(247,247,249);}}
    static Color rule {get{return contrast?SystemColors.GrayText:dark?Color.FromArgb(71,74,81):Color.FromArgb(219,222,229);}}
    static Color hoverColor {get{return dark?Color.FromArgb(49,51,57):Color.FromArgb(233,236,242);}}
    Dictionary<string,CheckBox> boxes=new Dictionary<string,CheckBox>();
    Label heading,subtitle,status,profileInfo;
    TextBox error;
    Panel optionsPanel;
    Button apply,back,clear,transfer;
    bool confirmRemoval,offerLaunch;
    ActivityBar bar;
    PictureBox logo;
    bool busy=false,done=false;
    int dpi;
    Font titleFont,bodyFont,choiceFont,detailFont,buttonFont;
    int U(int n){return (n*dpi+48)/96;}

    // Keep the entire row a native checkbox for tab, space and screen readers.
    static void Round(Graphics g,Rectangle bounds,int r,Color fill,Color border){
        int d=r*2,x=bounds.Left,y=bounds.Top,right=bounds.Right-1,bottom=bounds.Bottom-1;
        using(var path=new System.Drawing.Drawing2D.GraphicsPath()){
            path.AddArc(x,y,d,d,180,90);path.AddArc(right-d,y,d,d,270,90);
            path.AddArc(right-d,bottom-d,d,d,0,90);path.AddArc(x,bottom-d,d,d,90,90);
            path.CloseFigure();
            if(!contrast && fill.A==255 && bounds.Width>2 && bounds.Height>2 && fill!=paper){
                var top=Color.FromArgb(fill.R+(255-fill.R)/7,fill.G+(255-fill.G)/7,fill.B+(255-fill.B)/7);
                using(var brush=new System.Drawing.Drawing2D.LinearGradientBrush(bounds,top,fill,84f))
                    g.FillPath(brush,path);
                using(var edge=new Pen(Color.FromArgb(78,Color.White)))g.DrawPath(edge,path);
            } else using(var brush=new SolidBrush(fill))g.FillPath(brush,path);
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
                case 6: case 7: case 8:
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
        public Font detailFont;
        bool hover;
        public Choice(){DoubleBuffered=true;}
        protected override void OnMouseEnter(EventArgs e){base.OnMouseEnter(e);hover=true;Invalidate();}
        protected override void OnMouseLeave(EventArgs e){base.OnMouseLeave(e);hover=false;Invalidate();}
        protected override void OnPaint(PaintEventArgs e){
            var g=e.Graphics;
            var form=(VideoSetup)FindForm();
            g.Clear(form.BackColor);
            g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            int center=Height/2,side=form.U(22);
            if(Enabled&&hover&&!contrast)Round(g,ClientRectangle,form.U(10),hoverColor,Color.Empty);
            DrawComponent(g,new Rectangle(form.U(13),center-side/2,side,side),index,Checked?linkText:muted);
            int start=form.U(48),end=Width-form.U(122);
            TextRenderer.DrawText(g,Text,Font,new Rectangle(start,form.U(5),end-start,form.U(21)),ink,middle);
            TextRenderer.DrawText(g,desc[index],detailFont,new Rectangle(start,form.U(26),end-start,form.U(20)),muted,middle);
            TextRenderer.DrawText(g,amount,detailFont,new Rectangle(end,0,form.U(60),Height),muted,middle|TextFormatFlags.Right);

            int w=form.U(34),h=form.U(20),gap=form.U(2),x=Width-form.U(12)-w,y=center-h/2;
            var track=Checked?accent:contrast?SystemColors.Window:dark?Color.FromArgb(102,106,115):Color.FromArgb(128,134,144);
            Round(g,new Rectangle(x,y,w,h),h/2,track,contrast?ink:Color.Empty);
            int thumb=h-gap*2-1;
            var thumbColor=contrast?(Checked?SystemColors.HighlightText:ink):Color.White;
            using(var brush=new SolidBrush(thumbColor))
                g.FillEllipse(brush,x+gap+(Checked?w-h:0),y+gap,thumb,thumb);
            if(Focused&&ShowFocusCues)
                Round(g,Rectangle.Inflate(ClientRectangle,-1,-1),form.U(10),Color.Transparent,linkText);
        }
    }

    class SetupButton:Button {
        public bool primary,link;
        bool hover,pressed;
        public SetupButton(){DoubleBuffered=true;}
        protected override void OnMouseEnter(EventArgs e){base.OnMouseEnter(e);hover=true;Invalidate();}
        protected override void OnMouseLeave(EventArgs e){base.OnMouseLeave(e);hover=false;pressed=false;Invalidate();}
        protected override void OnMouseDown(MouseEventArgs e){base.OnMouseDown(e);pressed=true;Invalidate();}
        protected override void OnMouseUp(MouseEventArgs e){base.OnMouseUp(e);pressed=false;Invalidate();}
        protected override void OnPaint(PaintEventArgs e){
            if(contrast){base.OnPaint(e);return;}
            var g=e.Graphics;
            var form=(VideoSetup)Parent;
            g.Clear(form.BackColor);
            g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            var fill=primary?accent:link?paper:dark?Color.FromArgb(62,64,69):Color.FromArgb(231,233,238);
            if(hover)fill=primary?Color.FromArgb(7,94,195):dark?Color.FromArgb(72,75,82):Color.FromArgb(220,224,231);
            if(pressed)fill=primary?Color.FromArgb(6,74,160):dark?Color.FromArgb(52,54,60):Color.FromArgb(204,211,221);
            if(!Enabled)fill=link?paper:rule;
            var box=ClientRectangle;
            if(Focused&&ShowFocusCues){
                Round(g,box,form.U(12),linkText,Color.Empty);
                box.Inflate(-form.U(2),-form.U(2));
                Round(g,box,form.U(10),paper,Color.Empty);
            }
            box=Rectangle.Inflate(ClientRectangle,-form.U(4),-form.U(4));
            Round(g,box,Math.Min(form.U(16),box.Height/2),fill,Color.Empty);
            var fg=Enabled?(primary?Color.White:link?linkText:ink):muted;
            TextRenderer.DrawText(g,Text,Font,ClientRectangle,fg,middle|TextFormatFlags.HorizontalCenter);
        }
    }

    class ActivityBar:Control {
        readonly System.Windows.Forms.Timer timer=new System.Windows.Forms.Timer{Interval=40};
        int tick;
        public ActivityBar(){
            AccessibleRole=AccessibleRole.ProgressBar;
            AccessibleName="Выполняется установка";
            TabStop=false;
            DoubleBuffered=true;
            timer.Tick+=delegate{tick=(tick+1)%80;Invalidate();};
        }
        protected override void OnVisibleChanged(EventArgs e){
            base.OnVisibleChanged(e);
            timer.Enabled=Visible&&SystemInformation.IsMenuAnimationEnabled;
        }
        protected override void OnPaint(PaintEventArgs e){
            var g=e.Graphics;
            g.Clear(Parent.BackColor);
            g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            Round(g,ClientRectangle,Height/2,rule,Color.Empty);
            int t=timer.Enabled?(tick<=40?tick:80-tick):20;
            int w=Width/4,x=(int)((Width-w)*(long)t*t*(60-t)/32000);
            Round(g,new Rectangle(x,0,w,Height),Height/2,accent,Color.Empty);
        }
        protected override void Dispose(bool disposing){
            if(disposing)timer.Dispose();
            base.Dispose(disposing);
        }
    }

    [System.Runtime.InteropServices.DllImport("user32.dll",CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
    static extern uint PrivateExtractIcons(string file,int index,int width,int height,out IntPtr icon,out uint id,uint count,uint flags);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool DestroyIcon(IntPtr icon);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern uint GetDpiForWindow(IntPtr window);

    Bitmap LogoAt(int size){
        IntPtr handle;
        uint id;
        if(PrivateExtractIcons(Assembly.GetExecutingAssembly().Location,0,size,size,out handle,out id,1,0)==1&&handle!=IntPtr.Zero){
            try{return Icon.FromHandle(handle).ToBitmap();}
            finally{DestroyIcon(handle);}
        }
        return Icon.ToBitmap();
    }
    static void RunInteractive(){
        IntPtr previous=IntPtr.Zero;
        try{previous=SetThreadDpiAwarenessContext(new IntPtr(-4));}catch(EntryPointNotFoundException){}
        try{Application.Run(new VideoSetup());}
        finally{if(previous!=IntPtr.Zero)SetThreadDpiAwarenessContext(previous);}
    }
    protected override void WndProc(ref Message m){
        base.WndProc(ref m);
        if(m.Msg==0x02E0&&apply!=null)LayoutForDpi(m.WParam.ToInt32()&0xffff);
    }
    protected override void OnLoad(EventArgs e){
        base.OnLoad(e);
        int d=dpi;
        try{d=(int)GetDpiForWindow(Handle);}catch(EntryPointNotFoundException){}
        if(d>0&&d!=dpi)LayoutForDpi(d);
        else LayoutPhase();
    }
    static void DisposeFont(Font f){if(f!=null)f.Dispose();}
    void DisposeFonts(){
        DisposeFont(titleFont);DisposeFont(bodyFont);DisposeFont(choiceFont);DisposeFont(detailFont);DisposeFont(buttonFont);
    }
    protected override void Dispose(bool disposing){
        if(disposing&&logo!=null){
            if(logo.Image!=null){logo.Image.Dispose();logo.Image=null;}
            DisposeFonts();logo=null;
        }
        base.Dispose(disposing);
    }
    Font UiFont(int px,bool strong){
        return new Font(strong?"Segoe UI Semibold":"Segoe UI",U(px),FontStyle.Regular,GraphicsUnit.Pixel);
    }
    void LayoutForDpi(int value){
        if(value<96||value==dpi)return;
        dpi=value;
        SuspendLayout();
        var previous=logo.Image;
        logo.Image=LogoAt(U(52));
        if(previous!=null)previous.Dispose();
        var old=new[]{titleFont,bodyFont,choiceFont,detailFont,buttonFont};
        titleFont=UiFont(18,true);bodyFont=UiFont(14,false);choiceFont=UiFont(14,true);
        detailFont=UiFont(13,false);buttonFont=UiFont(14,true);
        heading.Font=titleFont;subtitle.Font=bodyFont;status.Font=detailFont;error.Font=detailFont;
        profileInfo.Font=detailFont;transfer.Font=detailFont;
        foreach(Choice row in boxes.Values){row.Font=choiceFont;row.detailFont=detailFont;}
        back.Font=apply.Font=buttonFont;clear.Font=detailFont;
        // Control.Font can retain the old instance if two scales round
        // to the same pixel size. Only release fonts no control still owns.
        foreach(var f in old)
            if(f!=null&&!Controls.Cast<Control>().Concat(boxes.Values.Cast<Control>()).Any(c=>ReferenceEquals(c.Font,f)))f.Dispose();
        LayoutPhase();
        ResumeLayout(true);
        Invalidate(true);
    }
    Label Line(Color color){
        var lab=new Label{ForeColor=color,TextAlign=ContentAlignment.MiddleLeft,UseMnemonic=false,
                          Margin=Padding.Empty,Padding=Padding.Empty,BackColor=BackColor};
        Controls.Add(lab);return lab;
    }
    Button ActionButton(string text,bool primary){
        var button=new SetupButton{Text=text,primary=primary,Cursor=Cursors.Hand};
        Controls.Add(button);return button;
    }
    static string SizeOf(long length){return Math.Ceiling(length/1000000.0)+" МБ";}
#if BUNDLE
    string Title(){return SetupBuild.Label;}
#else
    string Title(){return "HrenOvium";}
#endif
    string ActionName(){
        return update?"Обновить загрузчик":upgrade?"Обновить":setup?"Установить":"Применить";
    }
    string Subtitle(){
#if PREVIEW
        return "Отдельный профиль и ярлык Preview";
#else
        return upgrade?"Выберите модули для обновления.":setup?"Инструменты можно добавить позже.":"Выбор можно изменить в любое время.";
#endif
    }
    void Place(Control c,int x,int y,int w,int h){
        c.SetBounds(U(x),U(y),U(x+w)-U(x),U(y+h)-U(y));
    }
    void LayoutPhase(){LayoutAtHeight(0);}
    void LayoutAtHeight(int heightLimit){
        SuspendLayout();
        bool choose=!busy&&!done;
        bool list=choose&&!update;
        bool failed=choose&&error.TextLength>0;
        int w=list?512:424;
        bool showProfile=false,offerImport=false;
#if BUNDLE && !PREVIEW
        showProfile=list;
        offerImport=done&&!fromBrowser&&!systemLevel&&MayLaunch();
#endif
        int extra=showProfile?52:0;
        int rows=groups.Length*52;
        int h=list?196+rows+extra:choose?166:busy?116:140;
        if(failed)h+=70;
        int detailHeight=update&&choose?56:26;
        if(busy){
            int measured=TextRenderer.MeasureText(subtitle.Text,bodyFont,new Size(U(w-108),Int32.MaxValue),TextFormatFlags.WordBreak|TextFormatFlags.NoPrefix).Height;
            detailHeight=Math.Max(detailHeight,(measured*96+dpi-1)/dpi);
            h+=detailHeight-26;
        }
        var center=new Point(Left+Width/2,Top+Height/2);
        var work=Screen.FromPoint(center).WorkingArea;
        bool onScreen=StartPosition!=FormStartPosition.Manual||work.Contains(center);
        int limit=onScreen?work.Height-(Height-ClientSize.Height)-U(12):U(h);
        if(heightLimit>0)limit=heightLimit;
        // Scroll just the component choices. Keep the summary, the primary
        // action and Cancel reachable even on a 720p display or at high DPI.
        int fullRows=rows;
        int available=Math.Max(0,limit*96/dpi);
        if(list && h>available){
            if(failed && showProfile && available<h-fullRows+52){
                showProfile=false;
                h-=extra;
                extra=0;
            }
            // Fit complete rows at the first and last scroll positions.
            rows=Math.Min(fullRows,Math.Max(1,(available-(h-fullRows))/52)*52);
            h-=fullRows-rows;
        }
        bool compact=list && rows<fullRows;
        bool scroll=limit<U(h);
        var target=new Size(U(w)+(scroll?SystemInformation.VerticalScrollBarWidth:0),Math.Min(U(h),Math.Max(U(100),limit)));
        bool reposition=onScreen&&Visible&&WindowState==FormWindowState.Normal&&ClientSize!=target;
        AutoScrollPosition=Point.Empty;
        AutoScroll=scroll;
        AutoScrollMinSize=scroll?new Size(U(w),U(h)):Size.Empty;
        ClientSize=target;
        if(reposition){
            Left=Math.Max(work.Left,Math.Min(work.Right-Width,center.X-Width/2));
            Top=Math.Max(work.Top,Math.Min(work.Bottom-Height,center.Y-Height/2));
        }
        Place(logo,20,18,52,52);
        Place(heading,84,16,w-(list?208:108),28);
        Place(subtitle,84,44,w-(list?208:108),detailHeight);
        clear.Visible=list;
        Place(clear,w-122,35,102,40);
        optionsPanel.SuspendLayout();
        optionsPanel.Visible=list;
        optionsPanel.AutoScrollPosition=Point.Empty;
        optionsPanel.AutoScroll=compact;
        optionsPanel.AutoScrollMinSize=compact?new Size(0,U(fullRows)):Size.Empty;
        Place(optionsPanel,0,80,w,rows);
        for(int i=0;i<groups.Length;i++){
            var row=boxes[groups[i]];
            row.Visible=list;
            Place(row,12,i*52,w-(compact?36:24),52);
        }
        optionsPanel.ResumeLayout(true);
        if(compact && optionsPanel.ContainsFocus){
            foreach(var row in boxes.Values)
                if(row.Focused)optionsPanel.ScrollControlIntoView(row);
        }
        profileInfo.Visible=showProfile;
        Place(profileInfo,24,134+rows,w-48,46);
        transfer.Visible=offerImport;
        Place(transfer,16,h-58,252,42);
        status.Visible=list;
        Place(status,24,86+rows,w-48,46);
        error.Visible=failed;
        if(failed){
            int required=TextRenderer.MeasureText(error.Text,detailFont,new Size(U(w-52),Int32.MaxValue),TextFormatFlags.WordBreak|TextFormatFlags.TextBoxControl|TextFormatFlags.NoPrefix).Height;
            error.ScrollBars=required>U(58)?ScrollBars.Vertical:ScrollBars.None;
            Place(error,24,list?134+rows+extra:108,w-48,62);
        }
        bar.Visible=busy;
        Place(bar,24,busy?h-28:88,w-48,4);
        back.Visible=choose;
        apply.Visible=!busy;
        int width=done?108:update?204:132;
        Place(apply,w-20-width,h-58,width,42);
        Place(back,w-20-width-112,h-58,108,42);
        ResumeLayout(true);
        Invalidate();
    }
    VideoSetup(){
        SuspendLayout();
        Text=setup?Title():"HrenOvium · Видео";
        StartPosition=FormStartPosition.CenterScreen;
        AutoScaleMode=AutoScaleMode.None;
        FormBorderStyle=FormBorderStyle.FixedDialog;MaximizeBox=false;
        BackColor=paper;ForeColor=ink;
        Icon=Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location);
        logo=new PictureBox{SizeMode=PictureBoxSizeMode.Zoom,TabStop=false,AccessibleRole=AccessibleRole.Graphic,AccessibleName="HrenOvium"};
        Controls.Add(logo);
        heading=Line(ink);subtitle=Line(muted);status=Line(muted);
        status.AccessibleRole=AccessibleRole.StatusBar;
        profileInfo=Line(ink);
        profileInfo.Text=upgrade?
            "Пароли, закладки, группы вкладок и настройки останутся в профиле.\nДля данных другого браузера откройте «Настройки → Импорт».":
            "После установки можно перенести закладки, историю и настройки.\nПароли импортируются отдельно через менеджер паролей.";
        error=new TextBox{ReadOnly=true,Multiline=true,WordWrap=true,ScrollBars=ScrollBars.Vertical,
            AccessibleName="Ошибка",BorderStyle=BorderStyle.None,BackColor=BackColor,
            ForeColor=contrast?ink:dark?Color.FromArgb(255,165,154):Color.FromArgb(171,45,37)};
        Controls.Add(error);
        optionsPanel=new Panel{TabIndex=0,TabStop=false,Margin=Padding.Empty,Padding=Padding.Empty,
            BackColor=BackColor,AccessibleName="Компоненты HrenOvium"};
        Controls.Add(optionsPanel);
        for(int i=0;i<groups.Length;i++){
            string group=groups[i];
            string amount=SizeOf(packages.Where(p=>p.group==group).Sum(p=>p.size));
            var cb=new Choice{Text=names[i],index=i,amount=amount,
                AccessibleDescription=desc[i]+". "+amount,TabIndex=i,Visible=!update,
                Checked=existing ? enabled.Contains(group) : group=="media",Cursor=Cursors.Hand};
            cb.Margin=Padding.Empty;
            boxes.Add(group,cb);optionsPanel.Controls.Add(cb);
            cb.CheckedChanged+=delegate{RefreshState(group);};
        }
        bar=new ActivityBar{Visible=false};
        Controls.Add(bar);
        clear=ActionButton("Снять все",false);
        ((SetupButton)clear).link=true;
        clear.AccessibleName="Снять выбор всех компонентов";
        back=ActionButton("Отмена",false);
        apply=ActionButton(ActionName(),true);
        transfer=ActionButton("Импорт из другого браузера",false);
        ((SetupButton)transfer).link=true;
        transfer.TabIndex=groups.Length+4;
        transfer.Click+=delegate{OpenBrowser(true);};
        clear.TabIndex=groups.Length;error.TabIndex=groups.Length+1;
        back.TabIndex=groups.Length+2;apply.TabIndex=groups.Length+3;
        clear.Click+=delegate{
            foreach(var cb in boxes.Values)cb.Checked=false;
            if(!clear.Enabled)boxes["media"].Focus();
        };
        back.Click+=delegate{Close();};
        apply.Click+=async delegate{await Go();};
        FormClosing+=delegate(object sender,FormClosingEventArgs e){if(busy)e.Cancel=true;};
        AcceptButton=apply;CancelButton=back;
        RefreshState("");
        if(update)foreach(var b in boxes.Values)b.Enabled=false;
        using(var g=Graphics.FromHwnd(IntPtr.Zero))LayoutForDpi((int)Math.Round(g.DpiX));
        ResumeLayout(true);
    }
    void ResetHeading(){
        heading.Text=upgrade?"Обновление HrenOvium":setup?"Установка HrenOvium":update?"Обновление загрузчика":"Видео и перевод";
        subtitle.Text=update?"Обновить yt-dlp с GitHub? Выбранные компоненты сохранятся.":Subtitle();
    }
    void RefreshState(string group){
        if(group=="languages" && boxes[group].Checked)boxes["local"].Checked=true;
        if(group=="local" && !boxes[group].Checked)boxes["languages"].Checked=false;
        if(group=="gpu" && boxes[group].Checked)boxes["asr"].Checked=true;
        if(group=="asr" && !boxes[group].Checked)boxes["gpu"].Checked=false;
        long total=packages.Where(p=>boxes[p.group].Checked && !Available(p)).Sum(p=>p.size);
        clear.Enabled=boxes.Values.Any(cb=>cb.Checked);
        ResetHeading();
        confirmRemoval=false;
        if(!busy&&!done)apply.Text=ActionName();
        int removed=enabled.Count(g=>boxes.ContainsKey(g)&&!boxes[g].Checked);
        int added=groups.Count(g=>boxes[g].Checked&&!enabled.Contains(g));
        status.Text=(total==0?"Скачивать ничего не нужно.":"Загрузка из внешних источников до "+SizeOf(total)+".")+"\n"+
            (removed>0?"Удалим модули без отметки ("+removed+")."+(added>0?" Добавим ещё "+added+".":""):
            upgrade?(added==0?"Состав модулей не изменится.":"К установке — "+added+". Остальные останутся."):
            "Облачная обработка отключена. Выбор сохранится при обновлении.");
        if(error.TextLength!=0){
            error.Clear();
            apply.Text=ActionName();
            LayoutPhase();
        }
    }
    void ShowState(string text){
        if(InvokeRequired){BeginInvoke(new Action<string>(ShowState),text);return;}
        if(!busy||subtitle.Text==text)return;
        subtitle.Text=text;
        bar.AccessibleDescription=text;
        if(subtitle.Height!=U(26)||TextRenderer.MeasureText(text,bodyFont).Width>subtitle.Width)LayoutPhase();
    }
    void StartProgress(){
        busy=true;
        error.Clear();
        apply.Enabled=back.Enabled=false;
        foreach(var b in boxes.Values)b.Enabled=false;
        heading.Text=upgrade?"Обновление HrenOvium":setup?"Установка HrenOvium":update?"Обновление загрузчика":"Настройка компонентов";
        subtitle.Text=update?"Проверяем версию yt-dlp…":setup?"Готовим файлы браузера…":"Проверяем файлы…";
        LayoutPhase();
    }
    void FinishProgress(string message){
        busy=false;
        done=message==null;
        apply.Enabled=back.Enabled=true;
        if(done){
#if PREVIEW
            heading.Text="HrenOvium Preview установлен";
            subtitle.Text="Запустите браузер с ярлыка Preview.";
#else
            heading.Text=upgrade?"HrenOvium обновлён":update?"Загрузчик обновлён":setup?"HrenOvium установлен":"Изменения сохранены";
            subtitle.Text=upgrade?"Ваш профиль сохранён.":setup?"Откройте HrenOvium из меню «Пуск».":"Настройки применены.";
#endif
            offerLaunch=upgrade&&MayLaunch();
            apply.Text=offerLaunch?"Открыть":"Готово";
        }else{
            ResetHeading();
            if(!update)foreach(var b in boxes.Values)b.Enabled=true;
            error.Text=String.IsNullOrWhiteSpace(message)?"Не удалось завершить установку. Повторите попытку.":message;
            apply.Text="Повторить";
        }
        LayoutPhase();
        apply.Focus();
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
    void OpenBrowser(bool import){
        if(!done||!MayLaunch())return;
        try{
            if(!InstalledHere())throw new InvalidOperationException();
            string args=(upgrade?"--restore-last-session ":"")+
                (import?"chrome://settings/#import-title":"");
            using(Process.Start(new ProcessStartInfo(InstalledBrowser,args){UseShellExecute=false})){}
            Close();
        }catch{
            subtitle.Text="Откройте HrenOvium из меню «Пуск».";
            offerLaunch=false;
            apply.Text="Готово";
        }
    }
    async Task Go(){
        if(done){
            if(offerLaunch)OpenBrowser(false);
            else Close();
            return;
        }
        if(!update&&!confirmRemoval&&enabled.Any(g=>boxes.ContainsKey(g)&&!boxes[g].Checked)){
            confirmRemoval=true;
            status.Text="Удалим модули без отметки. Ваши файлы и профиль останутся.\nЧтобы продолжить, подтвердите выбор.";
            apply.Text="Подтвердить";
            apply.Focus();
            return;
        }
        confirmRemoval=false;
        string choice=update?"update":String.Join(",",groups.Where(g=>boxes[g].Checked));
        StartProgress();
        try{
            await Task.Run(()=>Install(choice));
            FinishProgress(null);
#if BUNDLE && !PREVIEW
            // The browser broker restores the original profile after we exit.
            if(fromBrowser)Close();
#endif
        }catch(Exception e){
            FinishProgress(e.Message);
        }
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
                if(existing){
                    var selection=json.Deserialize<State>(File.ReadAllText(state));
                    enabled=selection.groups;
                    installed=new HashSet<string>(selection.hashes??new string[0]);
                    enabled=MigrateVoices(enabled,installed);
                }
#if BUNDLE && !PREVIEW
                upgrade=InstalledHere();
                if(enabled==null || enabled.Except(groups).Any())
                    throw new Exception("Не удалось прочитать выбранные компоненты.");
                if(args.Contains("--personal-updater")){
                    if(args.Any(a=>a!="--personal-updater" && a!="--system-level"))
                        throw new Exception("Неизвестный параметр обновления.");
                    fromBrowser=true;
                    systemLevel=args.Contains("--system-level");
                    upgrade=true;
                    if(systemLevel){
                        // No per-user module changes in the elevated installer.
                        using(var form=new VideoSetup())form.Install(String.Join(",",enabled));
                        return;
                    }
                    existing=true;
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
                RunInteractive();
            }catch(Exception e){
                Environment.ExitCode=1;
                if(args.Any(a=>a.StartsWith("--components=")))Console.Error.WriteLine(e.Message);
                else MessageBox.Show(e.Message,"HrenOvium");
            }
        }
    }
}
