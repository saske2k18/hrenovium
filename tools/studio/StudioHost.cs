using System;
using System.IO;
using System.Diagnostics;
using System.Threading.Tasks;

class StudioHost {
    static int Main(string[] args) {
        if(args.Length<1 || args[0]!="chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/")return 2;
        var dir=AppDomain.CurrentDomain.BaseDirectory;
        var start=new ProcessStartInfo(Path.Combine(dir,@"runtime\python.exe"),"-B studio.py"){
            WorkingDirectory=dir, UseShellExecute=false,CreateNoWindow=true,
            RedirectStandardInput=true,RedirectStandardOutput=true
        };
        using(var child=Process.Start(start)){
            var input=child.StandardInput.BaseStream;
            Task.Run(delegate{
                try {
                    var source=Console.OpenStandardInput();
                    var buffer=new byte[32768];
                    int count;
                    while((count=source.Read(buffer,0,buffer.Length))>0){
                        input.Write(buffer,0,count);
                        input.Flush();
                    }
                }
                catch(IOException){}
                finally{try{input.Close();}catch{}}
            });
            try {child.StandardOutput.BaseStream.CopyTo(Console.OpenStandardOutput());}
            catch(IOException){try{input.Close();}catch{}}
            if(!child.WaitForExit(15000)){child.Kill();return 1;}
            return child.ExitCode;
        }
    }
}
